import {
  createContext,
  forwardRef,
  useContext,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
} from "react";
import {
  ChevronDown,
  CircleCheck,
  CircleHelp,
  CircleSlash,
  Crown,
  FileClock,
  Info,
  Lock,
  MessageCircle,
  RadioTower,
  RotateCw,
  Send,
  SquareTerminal,
  Terminal,
  TriangleAlert,
  UserMinus,
  UserPlus,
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
import { shouldSubmitComposerKey } from "@/ui/design/utils/composerKeys";
import { Chip } from "@/ui/design/patterns";
import {
  isDirectAgentRecipient,
  isFileOwnerRecipient,
  type CommentEntryView,
  type CommentProvenance,
  type CommentRecipientInput,
  type CommentRecipientView,
  type CommentSubjectInput,
  type CommentThreadView,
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
  formatCommentRelativeTime,
  fullTime,
  hasRecordedReceipt,
  isoTime,
  lineRangeLabel,
  replyDoorAuthorText,
  sendingWords,
  targetStateWord,
} from "./commentFormat";
import type { CommentDeliveryIssue, CommentDeliveryRequest, CommentNotice } from "./useCommentThreads";
import { AuthoredMarkdown } from "@/ui/features/chat/rendering/AuthoredMarkdown";
import { ProjectReferenceScope, ReferenceScope, useReferenceScope } from "@/ui/features/references/ReferenceLink";
import { useProjectReferenceScope } from "@/ui/features/references/useProjectReferenceScope";
import type { ReferenceScope as ReferenceScopeValue } from "@/ui/features/references/references";
import { ProjectFleetLanes } from "@/ui/features/references/ProjectFleetLanes";
import { PeekFor, ProjectPersonPeek } from "@/ui/features/references/chips/kindChips";
import { useCommentMentions, type CommentMentionControl } from "./CommentMentions";

/** One element for a forwarded ref and the composer's own (the mention list needs the field). */
function useFieldRef(forwarded: Ref<HTMLTextAreaElement>) {
  const own = useRef<HTMLTextAreaElement | null>(null);
  const set = (node: HTMLTextAreaElement | null) => {
    own.current = node;
    if (typeof forwarded === "function") forwarded(node);
    else if (forwarded) (forwarded as { current: HTMLTextAreaElement | null }).current = node;
  };
  return { own, set };
}

/**
 * Marks density (a narrow side panel): words that repeat what an icon,
 * avatar or count already shows fold into that mark. Each folded word stays
 * the mark's accessible text and its hover text; nothing is lost, only drawn
 * smaller. Off by default.
 */
const CommentMarksContext = createContext(false);
export const CommentMarksProvider = CommentMarksContext.Provider;

export function useCommentMarks(): boolean {
  return useContext(CommentMarksContext);
}

/** A word that folds into the mark beside it under marks density. */
function Word({ children }: { children: ReactNode }) {
  return useCommentMarks() ? <span className="lens-comments-sr-only">{children}</span> : <>{children}</>;
}

/** Informational only: it never reads, opens or fetches what it names. */
export function CommentSubjectChip({ subject }: { subject: CommentSubjectInput }) {
  if (subject.kind === "task") {
    return (
      <div className="lens-comments-subject" data-kind="task" aria-label="Comment subject">
        <PeekFor {...(/^T-[1-9]\d*$/.test(subject.alias ?? "") ? { ticket: subject.alias ?? "" } : {})}>
          <span className="lens-comments-subject-alias">{subject.alias || "Task"}</span>
        </PeekFor>
        <span className="lens-comments-subject-title">{subject.title || "Untitled task"}</span>
      </div>
    );
  }
  if (subject.kind === "decision") {
    return (
      <div className="lens-comments-subject" data-kind="decision" aria-label="Comment subject">
        <PeekFor {...(/^D-[1-9]\d*$/.test(subject.alias ?? "") ? { decision: subject.alias ?? "" } : {})}>
          <span className="lens-comments-subject-alias">{subject.alias || "Decision"}</span>
        </PeekFor>
        <span className="lens-comments-subject-title">{subject.title || "Untitled decision"}</span>
      </div>
    );
  }
  if (subject.kind === "file") {
    const placement = subject.placement;
    return (
      <div className="lens-comments-subject" data-kind="file" aria-label="Comment subject">
        <div className="lens-comments-subject-line">
          <PeekFor file={{ path: subject.path, ...(placement?.startLine ? { line: placement.startLine } : {}) }}>
            <span className="lens-comments-subject-path">
              {subject.path}
            </span>
          </PeekFor>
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
        <PeekFor file={{ path: subject.path, ...(subject.range?.startLine ? { line: subject.range.startLine } : {}) }}>
          <span className="lens-comments-subject-path">
            {subject.path}
          </span>
        </PeekFor>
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
 * The panel's linked agents, when they are all of one project: the exact
 * runtime-link identities a comment can be sent to. A thread with no project
 * (a file outside every project) reads its @mentions against these links
 * only (T-968, TH-364; Bravo's hold on bce2946f): a linked agent is the chat's
 * agent chip with its peek, while any other agent, a channel or a message id
 * stays text. Never a Gateway scope, so no channel or message reads, and
 * never the project's authority: the links ride `agentLinks` with no
 * `projectId`, so a file path here stays metadata-only until Expand (Bravo's
 * hold on 13f1aa61), as in any projectless context.
 */
export type CommentLinkedAgents = Readonly<{ projectId: string; agents: readonly CommentRecipientInput[] }>;
const CommentLinkedAgentsContext = createContext<CommentLinkedAgents | null>(null);
export const CommentLinkedAgentsProvider = CommentLinkedAgentsContext.Provider;

function LinkedAgentsScope({ linked, children }: { linked: CommentLinkedAgents; children: ReactNode }) {
  const project = useProjectReferenceScope(linked.projectId);
  const value = useMemo<ReferenceScopeValue | null>(() => project ? {
    agentLinks: {
      projectId: linked.projectId,
      links: (project.links ?? []).filter((link) => linked.agents.some((agent) =>
        agent.projectId === linked.projectId && agent.kind === link.kind && agent.source === link.source &&
        agent.targetId === link.targetId)),
    },
  } : null, [linked, project]);
  return <ReferenceScope value={value}><ProjectFleetLanes projectId={null}>{children}</ProjectFleetLanes></ReferenceScope>;
}

const CommentBodyProjectContext = createContext<string | null>(null);

/** Only authored body references may look up peers of the thread's exact project. */
function CommentBodyMarkdown({ content }: { content: string }) {
  const scope = useReferenceScope();
  const projectId = useContext(CommentBodyProjectContext);
  const bodyScope = useMemo(() => projectId && scope?.projectId === projectId && !scope.gateway
    ? { ...scope, allowPeerAgentLookup: true }
    : scope, [projectId, scope]);
  const markdown = <AuthoredMarkdown content={content} allowBreakTags />;
  return bodyScope === scope ? markdown : <ReferenceScope value={bodyScope}>{markdown}</ReferenceScope>;
}

/** Stored threads keep their original project even when the selected workspace changes. */
export function CommentThreadScope({ thread, children }: { thread: CommentThreadView; children: ReactNode }) {
  const inherited = useReferenceScope();
  const linked = useContext(CommentLinkedAgentsContext);
  const bodyScopedChildren = (
    <CommentBodyProjectContext.Provider value={thread.projectId ?? null}>{children}</CommentBodyProjectContext.Provider>
  );
  if (!thread.projectId && !inherited && linked?.agents.length) {
    return <LinkedAgentsScope linked={linked}>{bodyScopedChildren}</LinkedAgentsScope>;
  }
  if (!thread.projectId || (inherited?.projectId === thread.projectId && !inherited.gateway)) {
    return <ProjectFleetLanes projectId={thread.projectId ?? null}>{bodyScopedChildren}</ProjectFleetLanes>;
  }
  return <ProjectReferenceScope projectId={thread.projectId}>{bodyScopedChildren}</ProjectReferenceScope>;
}

type AuthorEvidence = Pick<CommentEntryView, "createdAt" | "provenance">;
function CommentAuthorPeek({ author, evidence, openOnClick, children }: {
  author: CommentEntryView["author"];
  evidence?: AuthorEvidence;
  openOnClick: boolean;
  children: ReactElement;
}) {
  if (author.kind !== "agent" || !author.label) return children;
  return (
    <ProjectPersonPeek name={author.label} role="Wrote this comment"
      identity={{ author: { ...author, createdAt: evidence?.createdAt ?? 0, namedByScript: evidence?.provenance === "script" } }}
      openOnClick={openOnClick && Boolean(evidence)}>
      {children}
    </ProjectPersonPeek>
  );
}

/**
 * The author's avatar, decorative beside the name. An agent row draws the
 * identicon from the stored author id (else the label); a door reply's is
 * muted, so a captured recipient's mark never reads as verified authorship.
 * The user gets a neutral user glyph; an unrecognised row a placeholder.
 */
export function CommentAuthorAvatar({
  author,
  title,
  openOnClick = false,
  evidence,
}: {
  evidence?: AuthorEvidence;
  author: CommentEntryView["author"];
  /** Only passive author marks may open a lane. A containing disclosure or picker owns its click. */
  openOnClick?: boolean;
  /** Hover text, where the avatar stands in for the author's name. */
  title?: string;
}) {
  if (author.kind === "agent" || author.kind === "reply_door") {
    const avatar = (
      <span
        className="lens-comments-avatar"
        data-avatar="identicon"
        data-tone={author.kind === "reply_door" ? "muted" : undefined}
        aria-hidden="true"
        title={title}
      >
        <Identicon seed={author.id || author.label} className="lens-comments-avatar-mark" />
      </span>
    );
    return <CommentAuthorPeek author={author} evidence={evidence} openOnClick={openOnClick}>{avatar}</CommentAuthorPeek>;
  }
  const user = author.kind === "user";
  const Glyph = user ? UserRound : CircleHelp;
  return (
    <span className="lens-comments-avatar" data-avatar={user ? "user" : "unknown"} aria-hidden="true" title={title}>
      <Glyph aria-hidden="true" className="lens-comments-avatar-glyph" />
    </span>
  );
}

function authorName(author: CommentEntryView["author"]): string {
  return author.kind === "unrecognised" ? UNKNOWN_AUTHOR_NAME : author.label;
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
  const marks = useCommentMarks();
  // Marks: the user's own comments carry their avatar only (an agent keeps
  // its name beside its identicon); the alias moves into the time's hover.
  const nameFolds = marks && kind === "user";
  return (
    <li className="lens-comments-entry" data-author={kind} aria-label={`Comment ${entry.alias}`}>
      <div className="lens-comments-entry-head">
        <span className="lens-comments-entry-who">
          <CommentAuthorAvatar author={author} evidence={entry} title={nameFolds ? authorName(author) : undefined} openOnClick />
          <CommentAuthorPeek author={author} evidence={entry} openOnClick>
            <span className={nameFolds ? "lens-comments-author lens-comments-sr-only" : "lens-comments-author"}>
              {authorName(author)}
            </span>
          </CommentAuthorPeek>
          <CommentProvenanceMark author={author} provenance={entry.provenance} />
        </span>
        <span className="lens-comments-entry-meta">
          {(() => {
            const rel = formatCommentRelativeTime(entry.createdAt);
            if (!rel) return null;
            const full = fullTime(entry.createdAt);
            return (
              <time
                className="lens-comments-time"
                dateTime={isoTime(entry.createdAt)}
                title={marks ? (full ? `${full} · ${entry.alias}` : entry.alias) : full}
              >
                {rel}
              </time>
            );
          })()}
          <span className={marks ? "lens-comments-entry-alias lens-comments-sr-only" : "lens-comments-entry-alias"}>
            {entry.alias}
          </span>
        </span>
      </div>
      <div className="lens-comments-body lens-comments-markdown markdown-body">
        <CommentBodyMarkdown content={entry.body} />
      </div>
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
  /**
   * Who a saved comment may be sent to from its row, each with its request:
   * the thread's registered recipients (admitted through their rows), or,
   * on a thread with no recipient, the default (it registers them).
   */
  sendTargets: readonly { target: CommentDeliveryTarget; request: CommentDeliveryRequest }[];
  /** False when the thread is closed or comments are read-only. */
  canAct: boolean;
  onDeliver: (request: CommentDeliveryRequest) => void;
  /** Live targets available for retargeting a failed/stuck delivery. */
  retargetTargets?: readonly CommentDeliveryTarget[];
  /** Clear a stuck non-accepted delivery so the comment returns to clean unsent state. */
  onResetDelivery?: (entryId: string, options?: { allowUnknown?: boolean }) => void;
  /** Clear a stuck non-accepted delivery and immediately send to a chosen live target. */
  onRetargetDelivery?: (
    entryId: string,
    target: CommentDeliveryTarget,
    options?: { allowUnknown?: boolean },
  ) => void;
  /** Optional inline one-click owner picker rendered on unsent drafts with no recipients. */
  draftOwnerPicker?: ReactNode;
  /**
   * In a send to several: an admitted recipient's own outcome that is not a
   * receipt (thread recipient row → notice), shown on that recipient's record
   * in place of "No receipt yet", with a Retry for that recipient only.
   */
  recipientNotices?: Readonly<Record<string, CommentDeliveryIssue>>;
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
  const marks = useCommentMarks();
  return (
    <div className="lens-comments-delivery-row">
      <span
        className="lens-comments-delivery-mark"
        data-tone="warning"
        title={(marks && detail ? `${summary}: ${detail}` : detail || (marks ? summary : undefined)) || undefined}
      >
        <TriangleAlert aria-hidden="true" className="lens-comments-mark-icon" />
        <Word>{summary}</Word>
      </span>
      {retry}
      {detail && (
        <Button
          variant="ghost"
          size={marks ? "icon-xs" : "xs"}
          aria-expanded={expanded}
          aria-controls={detailsId}
          title={marks ? "Details" : undefined}
          onClick={() => setExpanded((previous) => !previous)}
        >
          {marks ? <Info aria-hidden="true" className="lens-comments-mark-icon" /> : null}
          <Word>Details</Word>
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
  const marks = useCommentMarks();
  if (controls?.sendingTo) {
    return (
      <p className="lens-comments-delivery" role="status">
        {sendingWords(controls.sendingTo)}
      </p>
    );
  }
  const retryButton = (request: CommentDeliveryRequest | null) => {
    if (!controls?.canAct || !request) return false;
    const who = request.kind === "target" || request.kind === "member"
      ? request.target.label
      : request.kind === "several"
        ? request.targets.map((target) => target.label).join(", ")
        : request.displayLabel;
    const name = `Send ${entry.alias} to ${who} again`;
    return (
      <Button
        variant="ghost"
        size={marks ? "icon-xs" : "xs"}
        className="lens-comments-delivery-action"
        aria-label={name}
        title={marks ? name : undefined}
        onClick={() => controls.onDeliver(request)}
      >
        <RotateCw aria-hidden="true" className="lens-comments-mark-icon" />
        <Word>Retry</Word>
      </Button>
    );
  };
  const issue = controls?.notice;
  const issueRequest = issue?.request;
  const isIssueRecipient = (row: CommentEntryView["delivery"][number]) =>
    issueRequest?.kind === "file-owner-retry" || issueRequest?.kind === "direct-retry"
      ? row.snapshotId === issueRequest.snapshotId
      : issueRequest?.kind === "retry" && row.threadRecipientId === issueRequest.threadRecipientId;
  // Another view may have recovered the missing receipt since this send failed.
  const accepted = entry.delivery.some((row) => isIssueRecipient(row) && row.state === "accepted_by_bus");
  const notice = issue && !accepted && (
    <DeliveryIssue summary={issue.summary} detail={issue.detail} retry={retryButton(issue.request)} />
  );
  const listed = controls ? entry.delivery.length > 0 : hasRecordedReceipt(entry.delivery);
  if (!listed) {
    // A notice with a Retry stands alone; one without (choose again) keeps the row's current actions.
    if (notice && issue?.request) return notice;
    return (
      <>
        {notice}
        <div className="lens-comments-delivery-row">
          <span className="lens-comments-delivery-mark" title={NOT_SENT_TOOLTIP}>
            <FileClock aria-hidden="true" className="lens-comments-mark-icon" />
            <Word>{NOT_SENT_MARKER}</Word>
          </span>
          {controls?.canAct && controls.sendTargets.map(({ target, request }) => {
            // A send that also adds the agent to the thread says so on the
            // action itself (ruling 1, Bravo 2026-11-24): never only on hover.
            const adds = request.kind === "target" && !target.direct;
            const name = adds ? `Add ${target.label} to thread and send ${entry.alias}` : `Send ${entry.alias} to ${target.label}`;
            return (
              <Button
                key={target.linkId}
                variant="ghost"
                size="xs"
                className="lens-comments-delivery-action"
                aria-label={name}
                title={adds ? `${joinsThreadText(target.label)}.` : marks ? name : undefined}
                onClick={() => controls.onDeliver(request)}
              >
                {adds ? <UserPlus aria-hidden="true" className="lens-comments-mark-icon" /> : null}
                <Send aria-hidden="true" className="lens-comments-mark-icon" />
                {marks ? (
                  <Identicon seed={target.recipient.targetId} className="lens-comments-avatar" />
                ) : null}
                <span>{adds ? `Add ${target.label} to thread and send` : <Word>Send to {target.label}</Word>}</span>
              </Button>
            );
          })}
          {controls?.canAct && controls.sendTargets.length === 0 ? controls.draftOwnerPicker : null}
        </div>
      </>
    );
  }
  const retargetAndClearControls = (allowUnknown: boolean) => {
    if (!controls?.canAct || (!controls.onResetDelivery && !controls.onRetargetDelivery)) return null;
    const retargetOptions = controls.retargetTargets ?? [];
    return (
      <>
        {controls.onRetargetDelivery && retargetOptions.length > 0 ? (
          <Popover>
            <PopoverTrigger asChild>
              <Button
                variant="ghost"
                size="xs"
                className="lens-comments-delivery-action"
                aria-label={`Retarget ${entry.alias}`}
                title={`Send ${entry.alias} to another agent`}
              >
                <Send aria-hidden="true" className="lens-comments-mark-icon" />
                <span>Retarget</span>
              </Button>
            </PopoverTrigger>
            <PopoverContent align="start" aria-label={`Retarget ${entry.alias}`}>
              <div className="lens-comments-target-list" role="menu">
                {retargetOptions.map((target) => (
                  <Button
                    key={target.linkId}
                    variant="ghost"
                    size="xs"
                    role="menuitem"
                    onClick={() => controls.onRetargetDelivery?.(entry.id, target, { allowUnknown })}
                  >
                    <Identicon seed={target.recipient.targetId} className="lens-comments-avatar" />
                    <span>Send to {target.label}</span>
                  </Button>
                ))}
              </div>
            </PopoverContent>
          </Popover>
        ) : null}
        {controls.onResetDelivery ? (
          <Button
            variant="ghost"
            size="xs"
            className="lens-comments-delivery-action"
            aria-label={allowUnknown ? `Clear unconfirmed delivery for ${entry.alias}` : `Clear stuck delivery for ${entry.alias}`}
            title={allowUnknown ? "Clear unconfirmed delivery (may already have been sent)" : "Clear failed delivery and return to unsent draft"}
            onClick={() => controls.onResetDelivery?.(entry.id, { allowUnknown })}
          >
            <span>{allowUnknown ? "Clear unconfirmed" : "Clear"}</span>
          </Button>
        ) : null}
      </>
    );
  };
  const records = notice ? entry.delivery.filter((record) => !isIssueRecipient(record)) : entry.delivery;
  return (
    <>
      {records.length > 0 && (
        <ul className="lens-comments-delivery" aria-label={`Delivery records for ${entry.alias}`}>
          {records.map((record) => {
            const displayLabel = agentDisplayName(record.recipientLabel, record.targetId, record.recipient?.kind)
              ?? (record.recipient && controls?.nameForRecipient(record.recipient)) ?? "Agent";
            const canRetry = record.state !== "accepted_by_bus" && record.state !== "not_sent";
            const retry = !canRetry ? null : isFileOwnerRecipient(record.recipient)
              ? retryButton({ kind: "file-owner-retry", snapshotId: record.snapshotId, recipient: record.recipient,
                  label: record.recipientLabel, displayLabel })
              : isDirectAgentRecipient(record.recipient)
                ? retryButton({ kind: "direct-retry", snapshotId: record.snapshotId, recipient: record.recipient,
                    label: record.recipientLabel, displayLabel })
                : record.threadRecipientId !== null
                  ? retryButton({ kind: "retry", threadRecipientId: record.threadRecipientId,
                      snapshotId: record.snapshotId, label: record.recipientLabel, displayLabel })
                  : null;
            const entryHasAccepted = entry.delivery.some((row) => row.state === "accepted_by_bus");
            const recovery =
              !entryHasAccepted && (record.state === "failed" || record.state === "unknown")
                ? retargetAndClearControls(record.state === "unknown")
                : null;
            // This recipient's known outcome when its receipt could not be written (never "No receipt yet").
            // L8: direct recipients have no threadRecipientId, so fall back to snapshotId key.
            const own = record.state !== "accepted_by_bus"
              ? (record.threadRecipientId !== null
                  ? controls?.recipientNotices?.[record.threadRecipientId]
                  : undefined) ??
                controls?.recipientNotices?.[record.snapshotId] ??
                null
              : null;
            return (
              <li key={record.snapshotId} className="lens-comments-delivery-record">
                {own ? (
                  <DeliveryIssue summary={own.summary} detail={own.detail} retry={<>{retryButton(own.request)}{recovery}</>} />
                ) : record.state === "failed" || record.state === "unknown" ? (
                  <DeliveryIssue
                    summary={record.state === "failed" ? "Not sent" : deliveryLine(record, displayLabel)}
                    detail={record.detail}
                    retry={<>{retry}{recovery}</>}
                  />
                ) : (
                  record.state === "accepted_by_bus" ? (
                    <span className="lens-comments-delivery-sent" title={deliveryLine(record, displayLabel)}>
                      <span aria-hidden="true">✓</span> Sent to {displayLabel}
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
  groupLabel = null,
  onChange,
}: {
  targets: readonly CommentDeliveryTarget[];
  value: string | undefined;
  /** Several chosen (from the thread recipients controls): shown as one selected group. */
  groupLabel?: string | null;
  onChange: (linkId: string) => void;
}) {
  // Link ids cannot contain surrounding whitespace. An unselected picker
  // must distinguish waiting for its first read from an explicit Save only.
  const pendingValue = " ";
  const groupValue = "  ";
  return (
    <span className="lens-comments-target">
      <Send aria-hidden="true" className="lens-comments-mark-icon" />
      <Select
        className="lens-comments-target-select"
        aria-label={SEND_TO_LABEL}
        value={groupLabel ? groupValue : value ?? pendingValue}
        onChange={(event) => onChange(event.target.value)}
      >
        {groupLabel && <option value={groupValue} disabled hidden>{groupLabel}</option>}
        {value === undefined && !groupLabel && <option value={pendingValue} disabled hidden>…</option>}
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

/** The project manager first, then the project's other agents in stored order. */
export function targetsInPickerOrder(
  targets: readonly CommentDeliveryTarget[],
  projectManagerLinkId: string | null,
): CommentDeliveryTarget[] {
  const manager = targets.filter((target) => target.linkId === projectManagerLinkId);
  return [...manager, ...targets.filter((target) => target.linkId !== projectManagerLinkId)];
}

/**
 * The same picker as a checklist (the compact panel): one or several of the
 * project's agents, the project manager first and marked; none chosen is
 * Save only. Presence words stay on hover. On a thread with no recipient
 * yet (`onAdd`), each agent's row also carries the durable "Add <name> to
 * thread" (it sends nothing): one agent, one row.
 */
export function CommentTargetChecklist({
  targets,
  projectManagerLinkId,
  value,
  onChange,
  onAdd,
  addBusy = false,
}: {
  targets: readonly CommentDeliveryTarget[];
  projectManagerLinkId: string | null;
  value: readonly string[] | undefined;
  onChange: (linkIds: string[]) => void;
  onAdd?: (target: CommentDeliveryTarget) => void;
  addBusy?: boolean;
}) {
  const chosen = new Set(value ?? []);
  const ordered = targetsInPickerOrder(targets, projectManagerLinkId);
  return (
    <div className="lens-comments-target-list" role="group" aria-label={SEND_TO_LABEL}>
      {ordered.map((target) => {
        const word = targetStateWord(target.state);
        const option = (
          <label key={target.linkId} className="lens-comments-target-option" title={word ? `${target.label}, ${word}` : target.label}>
            <input
              type="checkbox"
              aria-label={target.label}
              checked={chosen.has(target.linkId)}
              disabled={value === undefined}
              onChange={(event) => {
                const next = ordered
                  .map((candidate) => candidate.linkId)
                  .filter((linkId) => (linkId === target.linkId ? event.target.checked : chosen.has(linkId)));
                onChange(next);
              }}
            />
            <Identicon seed={target.recipient.targetId} className="lens-comments-avatar" />
            <span>{target.label}</span>
            {target.linkId === projectManagerLinkId ? (
              <span role="img" aria-label="Project manager" title="Project manager" className="lens-comments-target-pm">
                <Crown aria-hidden="true" className="lens-comments-mark-icon" />
              </span>
            ) : null}
          </label>
        );
        if (!onAdd) return option;
        return (
          <div key={target.linkId} className="lens-comments-target-member">
            {option}
            <Button
              variant="ghost"
              size="icon-xs"
              className="lens-comments-target-add"
              aria-label={`Add ${target.label} to thread`}
              title={joinsThreadText(target.label)}
              disabled={addBusy}
              onClick={() => onAdd(target)}
            >
              <UserPlus aria-hidden="true" className="lens-comments-mark-icon" />
            </Button>
          </div>
        );
      })}
      {/* An explicit Save only (also when no agent is left to tick); it never sends. */}
      <Button
        variant="ghost"
        size="xs"
        className="lens-comments-target-save-only"
        aria-pressed={value !== undefined && chosen.size === 0}
        onClick={() => onChange([])}
      >
        {SAVE_ONLY_OPTION}
      </Button>
    </div>
  );
}

function ProjectManagerMark() {
  return (
    <span role="img" aria-label="Project manager" title="Project manager" className="lens-comments-target-pm">
      <Crown aria-hidden="true" className="lens-comments-mark-icon" />
    </span>
  );
}

/** Durable wording of the membership actions (Bravo 2026-11-24): they change who later comments go to. */
export function joinsThreadText(name: string): string {
  return `${name} will receive later comments on this thread`;
}
export function leavesThreadText(name: string): string {
  return `${name} will no longer receive later comments on this thread`;
}

/**
 * An existing thread's recipients for one comment (the explicit-choice cut,
 * Bravo 2026-11-24): tick who of the thread's registered recipients this
 * comment goes to (a subset changes no membership); "Remove <name> from
 * thread" and "Add <name> to thread" are separate, durable actions that send
 * nothing; Save only is always there and changes nothing.
 */
export function CommentMembershipChecklist({
  projectManagerLinkId = null,
  members,
  others,
  value,
  busy,
  unknown = null,
  onChange,
  onSaveOnly,
  onAdd,
  onRemove,
}: {
  /** The project manager is marked in both lists (A-142). */
  projectManagerLinkId?: string | null;
  /** The thread's registered recipients that are linked here. */
  members: readonly CommentDeliveryTarget[];
  /** Linked agents not on the thread. */
  others: readonly CommentDeliveryTarget[];
  value: readonly string[] | undefined;
  /** Who the thread goes to is not known yet: no ticking, adding or removing. */
  busy: boolean;
  /**
   * Why who the thread goes to is not known (pending or failed): said in
   * place of the members, never "No one is on this thread" (unknown is never none).
   */
  unknown?: string | null;
  onChange: (linkIds: string[]) => void;
  onSaveOnly: () => void;
  onAdd: (target: CommentDeliveryTarget) => void;
  onRemove: (target: CommentDeliveryTarget) => void;
}) {
  const chosen = new Set(value ?? []);
  return (
    <div className="lens-comments-target-list" role="group" aria-label={SEND_TO_LABEL}>
      {unknown ? <p className="lens-comments-hint">{unknown}</p>
        : members.length === 0 ? <p className="lens-comments-hint">No one is on this thread yet.</p> : null}
      {members.map((target) => (
        <div key={target.linkId} className="lens-comments-target-member">
          <label className="lens-comments-target-option" title={target.label}>
            <input
              type="checkbox"
              aria-label={target.label}
              checked={chosen.has(target.linkId)}
              disabled={busy}
              onChange={(event) => {
                const next = members
                  .map((candidate) => candidate.linkId)
                  .filter((linkId) => (linkId === target.linkId ? event.target.checked : chosen.has(linkId)));
                onChange(next);
              }}
            />
            <Identicon seed={target.recipient.targetId} className="lens-comments-avatar" />
            <span>{target.label}</span>
            {target.linkId === projectManagerLinkId ? <ProjectManagerMark /> : null}
          </label>
          <Button
            variant="ghost"
            size="icon-xs"
            className="lens-comments-target-remove"
            aria-label={`Remove ${target.label} from thread`}
            title={leavesThreadText(target.label)}
            disabled={busy}
            onClick={() => onRemove(target)}
          >
            <UserMinus aria-hidden="true" className="lens-comments-mark-icon" />
          </Button>
        </div>
      ))}
      {others.map((target) => (
        <Button
          key={target.linkId}
          variant="ghost"
          size="xs"
          className="lens-comments-target-add"
          aria-label={`Add ${target.label} to thread`}
          title={joinsThreadText(target.label)}
          disabled={busy}
          onClick={() => onAdd(target)}
        >
          <UserPlus aria-hidden="true" className="lens-comments-mark-icon" />
          <Identicon seed={target.recipient.targetId} className="lens-comments-avatar" />
          <span>{target.label}</span>
          {target.linkId === projectManagerLinkId ? <ProjectManagerMark /> : null}
        </Button>
      ))}
      <Button
        variant="ghost"
        size="xs"
        className="lens-comments-target-save-only"
        aria-pressed={value !== undefined && chosen.size === 0}
        onClick={onSaveOnly}
      >
        {SAVE_ONLY_OPTION}
      </Button>
    </div>
  );
}

/** The recipient control's face: who it goes to (avatars, the first name, +N), or Save only. */
export function CommentRecipientsFace({ targets }: { targets: readonly CommentDeliveryTarget[] | undefined }) {
  if (targets === undefined) return <ChevronDown aria-hidden="true" className="lens-comments-mark-icon" />;
  if (!targets.length) {
    return (
      <>
        <CircleSlash aria-hidden="true" className="lens-comments-mark-icon" />
        <ChevronDown aria-hidden="true" className="lens-comments-mark-icon" />
      </>
    );
  }
  return (
    <>
      <span className="lens-comments-recipient-avatars">
        {targets.slice(0, 3).map((target) => (
          <Identicon key={target.linkId} seed={target.recipient.targetId} className="lens-comments-avatar" />
        ))}
      </span>
      <span className="lens-comments-recipient-name">{targets[0]!.label}</span>
      {targets.length > 1 ? <span className="lens-comments-recipient-more">+{targets.length - 1}</span> : null}
      <ChevronDown aria-hidden="true" className="lens-comments-mark-icon" />
    </>
  );
}

export function CommentRecipientSelection({
  recipients,
  error,
}: {
  recipients: readonly CommentRecipientView[];
  error: string | null;
}) {
  const scope = useReferenceScope();
  if (error) {
    return <p className="lens-comments-recipients">Could not read this comment thread's recipients.</p>;
  }
  if (!recipients.length) return null;
  return (
    <div className="lens-comments-recipients" role="group" aria-label="Selected recipients">
      {recipients.map((recipient) => {
        // A saved recipient names one exact link. Another agent may now use its old name.
        const links = scope?.projectId === recipient.projectId
          ? scope.links?.filter((link) => link.kind === recipient.kind && link.source === recipient.source && link.targetId === recipient.targetId)
          : undefined;
        return (
          <PeekFor key={recipient.id} person={{ name: recipient.label, role: "Receives this reply" }}
            scope={{ projectId: recipient.projectId, links: links ?? [] }} openOnClick>
            <span className="lens-comments-recipient-peek">
              <Chip title={recipient.targetId}>
                <Identicon seed={recipient.targetId} className="lens-comments-avatar" />
                {recipient.label}
              </Chip>
            </span>
          </PeekFor>
        );
      })}
    </div>
  );
}

export type CommentComposerProps = {
  label: string;
  sendLabel: string;
  /** Compact presentation names the recipient on the action itself. */
  sendText?: string;
  /** A mark drawn before `sendText` (where it goes). */
  sendMark?: ReactNode;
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
  /** The Send button's hover text (a send that also registers someone says so). */
  sendTitle?: string;
  /**
   * Save the comment here without sending it, offered while there is no
   * automatic send (who the thread goes to is pending, unknown or failed, or
   * a choice is needed): local Save only always stays available.
   */
  onSaveOnly?: () => void;
  /** Save only is out of reach for now (a save is running). */
  saveOnlyBusy?: boolean;
  /** The target picker before Send (the full panel, always: it never moves between renders). Default: when there is no `sendText`. */
  targetFirst?: boolean;
  /** @mentions of the project's linked agents (absent: no @ list). */
  mentions?: CommentMentionControl | null;
};

export const CommentComposer = forwardRef<HTMLTextAreaElement, CommentComposerProps>(
  function CommentComposer(
    { label, sendLabel, sendText, sendMark, placeholder, value, busy, acknowledgement, onChange, onSend, onCancel, target, note, sendTitle, onSaveOnly, saveOnlyBusy = false, targetFirst = !sendText, mentions = null },
    ref,
  ) {
    const marks = useCommentMarks();
    const field = useFieldRef(ref);
    const mention = useCommentMentions({ control: mentions, value, onChange, fieldRef: field.own });
    const canSend = Boolean(value.trim()) && !busy;
    const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (mention.handleKeyDown(event)) return;
      if (!shouldSubmitComposerKey(event, "mod-enter")) return;
      event.preventDefault();
      if (canSend) onSend();
    };
    return (
      <div className="lens-comments-composer">
        {mention.chips}
        {mention.list(
          <Textarea
            ref={field.set}
            className="lens-comments-input"
            aria-label={label}
            placeholder={placeholder ?? "Write a comment"}
            rows={3}
            value={value}
            {...mention.fieldProps}
            onChange={(event) => {
              onChange(event.target.value);
              mention.handleChange(event);
            }}
            onKeyDown={onKeyDown}
          />,
        )}
        <div className="lens-comments-composer-row">
          {mention.button}
          {!sendText && <span className="lens-comments-hint">Ctrl+Enter</span>}
          {onCancel ? (
            <Button variant="ghost" size="xs" onClick={onCancel}>
              Cancel
            </Button>
          ) : null}
          {targetFirst && target}
          {onSaveOnly ? (
            <Button
              variant="ghost"
              size="xs"
              className="lens-comments-save-only"
              disabled={!value.trim() || saveOnlyBusy}
              title={NOT_SENT_TOOLTIP}
              onClick={onSaveOnly}
            >
              {SAVE_ONLY_OPTION}
            </Button>
          ) : null}
          <Button
            size="xs"
            variant={sendText ? "primary" : "default"}
            disabled={!canSend}
            aria-label={sendLabel}
            title={sendTitle ?? (marks ? sendLabel : undefined)}
            onClick={onSend}
          >
            {sendMark}
            {sendText ?? "Send"}
          </Button>
          {!targetFirst && target}
          {/* Marks: why there is no agent to send to is the icon's hover text. */}
          {note && marks ? <CommentHintMark icon={CircleSlash} label={note} /> : null}
        </div>
        {note && !marks ? <p className="lens-comments-hint">{note}</p> : null}
        {/* Marks: the saved comment shows in its thread; this line is spoken, not drawn. */}
        <p className={marks ? "lens-comments-ack lens-comments-sr-only" : "lens-comments-ack"} role="status" aria-live="polite">
          {acknowledgement ?? ""}
        </p>
      </div>
    );
  },
);

/**
 * One comment on a task card: avatar, name ("You" for the user's own), age,
 * then the text, cut at four lines with "Show all" (the task card mock-up,
 * screen 05). The provenance icon stays beside the name: who wrote a comment
 * is never shown more certain than the record says. The comment's alias is
 * the age's hover text.
 */
export function CommentCardEntry({ entry, delivery }: { entry: CommentEntryView; delivery?: ReactNode }) {
  const { author } = entry;
  const text = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  const [all, setAll] = useState(false);
  useEffect(() => {
    const node = text.current;
    if (!node || all) return;
    const measure = () => setLong(node.scrollHeight > node.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    // The Markdown chunk or a web font can change the content inside an already clamped box.
    if (content.current) observer.observe(content.current);
    return () => observer.disconnect();
  }, [entry.body, all]);
  const name = author.kind === "user" ? "You" : authorName(author);
  return (
    <li className="lens-comments-card-entry" data-author={author.kind} aria-label={`Comment ${entry.alias}`}>
      <CommentAuthorAvatar author={author} evidence={entry} openOnClick />
      <div className="lens-comments-card-entry-body">
        <div className="lens-comments-card-entry-head">
          <CommentAuthorPeek author={author} evidence={entry} openOnClick>
            <span className="lens-comments-author">{name}</span>
          </CommentAuthorPeek>
          <CommentProvenanceMark author={author} provenance={entry.provenance} />
          {(() => {
            const rel = formatCommentRelativeTime(entry.createdAt);
            if (!rel) return null;
            const full = fullTime(entry.createdAt);
            return (
              <time
                className="lens-comments-time"
                dateTime={isoTime(entry.createdAt)}
                title={full ? `${full} · ${entry.alias}` : entry.alias}
              >
                {rel}
              </time>
            );
          })()}
        </div>
        <div
          ref={text}
          className="lens-comments-card-text lens-comments-markdown markdown-body"
          data-cut={all ? undefined : "true"}
          tabIndex={-1}
          onFocus={(event) => {
            // Tabbing to a link or table control should reveal the content it acts on.
            if (long && !all && event.target !== event.currentTarget && event.target.matches(":focus-visible")) {
              setAll(true);
            }
          }}
        >
          <div ref={content}>
            <CommentBodyMarkdown content={entry.body} />
          </div>
        </div>
        {long && !all ? (
          <button type="button" className="lens-comments-card-link" onClick={() => {
            setAll(true);
            text.current?.focus({ preventScroll: true });
          }}>Show all</button>
        ) : null}
        {entry.provenance === "local" ? (delivery ?? <CommentDeliveryNote entry={entry} />) : null}
      </div>
    </li>
  );
}

export type CommentReplyLineProps = {
  label: string;
  /** The send's accessible name: who it goes to, and whether it adds them to the thread. */
  sendLabel: string;
  sendTitle?: string;
  /** The send also adds the recipient to the thread: said on the action itself (ruling 1). */
  adds: boolean;
  /** No one to send to: the action saves the comment here only. */
  saves: boolean;
  placeholder: string;
  value: string;
  busy: boolean;
  acknowledgement: string | null;
  onChange: (text: string) => void;
  onSend: () => void;
  onCancel?: () => void;
  /** The recipient control (who it goes to; opens the picker). */
  target?: ReactNode;
  /** A quiet line under the row (why there is no agent to send to). */
  note?: string | null;
  onSaveOnly?: () => void;
  saveOnlyBusy?: boolean;
  /** @mentions of the project's linked agents (absent: no @ list). */
  mentions?: CommentMentionControl | null;
};

/**
 * The task card's reply line: ONE row, the field, who it goes to and Send
 * (the task card mock-up). The field gets taller with its text. Ctrl+Enter sends.
 * What is sent and to whom is decided by the panel exactly as for the other
 * composers; this only draws it. A send that also adds the agent to the
 * thread says so on the action ("Add & send", its full name "Add <name> to
 * thread and send"); a send that only saves says "Save".
 */
export const CommentReplyLine = forwardRef<HTMLTextAreaElement, CommentReplyLineProps>(
  function CommentReplyLine(
    { label, sendLabel, sendTitle, adds, saves, placeholder, value, busy, acknowledgement, onChange, onSend, onCancel, target, note, onSaveOnly, saveOnlyBusy = false, mentions = null },
    ref,
  ) {
    const field = useFieldRef(ref);
    const mention = useCommentMentions({ control: mentions, value, onChange, fieldRef: field.own });
    const canSend = Boolean(value.trim()) && !busy;
    const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (mention.handleKeyDown(event)) return;
      if (!shouldSubmitComposerKey(event, "mod-enter")) return;
      event.preventDefault();
      if (canSend) onSend();
    };
    return (
      <div className="lens-comments-reply">
        {mention.chips}
        <div className="lens-comments-reply-row">
          {mention.list(
            <Textarea
              ref={field.set}
              className="lens-comments-input lens-comments-reply-input"
              aria-label={label}
              placeholder={placeholder}
              rows={1}
              value={value}
              {...mention.fieldProps}
              onChange={(event) => {
                onChange(event.target.value);
                mention.handleChange(event);
              }}
              onKeyDown={onKeyDown}
            />,
          )}
          {mention.button}
          {target}
          {onSaveOnly ? (
            <Button
              variant="ghost"
              size="xs"
              className="lens-comments-save-only"
              disabled={!value.trim() || saveOnlyBusy}
              title={NOT_SENT_TOOLTIP}
              onClick={onSaveOnly}
            >
              {SAVE_ONLY_OPTION}
            </Button>
          ) : null}
          {onCancel ? <Button variant="ghost" size="xs" onClick={onCancel}>Cancel</Button> : null}
          <Button
            size={adds || saves ? "xs" : "icon-sm"}
            variant="primary"
            className="lens-comments-send"
            data-adds={adds || undefined}
            disabled={!canSend}
            aria-label={sendLabel}
            title={sendTitle ?? sendLabel}
            onClick={onSend}
          >
            {adds ? <UserPlus aria-hidden="true" className="lens-comments-mark-icon" /> : null}
            {saves ? null : <Send aria-hidden="true" className="lens-comments-mark-icon" />}
            {adds ? <span>Add &amp; send</span> : saves ? <span>Save</span> : null}
          </Button>
        </div>
        {note ? <p className="lens-comments-hint">{note}</p> : null}
        {/* The saved comment shows in the thread; this line is spoken, not drawn. */}
        <p className="lens-comments-ack lens-comments-sr-only" role="status" aria-live="polite">{acknowledgement ?? ""}</p>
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
  openRequest,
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
  openRequest?: string;
  previewActions?: ReactNode;
}) {
  const marks = useCommentMarks();
  // "Closed (ticket done)" when its ticket or decision closed it.
  const closedText = thread.closedReason ? `Closed (${thread.closedReason})` : "Closed";
  // Marks: the folded summary already shows the state and the count.
  const head = (
    <div className="lens-comments-thread-head">
      <CopyAlias alias={thread.alias} what="comment thread" />
      <span className={marks ? "lens-comments-sr-only" : "lens-comments-state"} data-state={thread.state}>
        {thread.state === "open" ? "Open" : "Closed"}
      </span>
      {thread.title ? <span className="lens-comments-thread-title">{thread.title}</span> : null}
      <span className={marks ? "lens-comments-sr-only" : "lens-comments-count"}>{commentCountLabel(thread.entryCount)}</span>
      <span className="lens-comments-thread-actions">{actions}</span>
    </div>
  );
  const body = (
    <CommentThreadScope thread={thread}>
      <CommentRecipientSelection recipients={recipients} error={recipientsError} />
      {earlier}
      <CommentEntryList entries={entries} entryDelivery={entryDelivery} />
    </CommentThreadScope>
  );
  const feedback = error ? <CommentNoticeLine notice={error} /> : null;
  if (preview) {
    const latest = entries.at(-1);
    return (
      <article className="lens-comments-discussion-thread" aria-label={`Comment thread ${thread.alias}`}>
        <Disclosure
          className="lens-comments-fold lens-comments-preview"
          defaultOpen={initiallyExpanded}
          openRequest={openRequest}
          label={marks ? (
            <>
              <span className="lens-comments-state lens-comments-preview-count" title={commentCountLabel(thread.entryCount)}>
                <MessageCircle aria-hidden="true" className="lens-comments-mark-icon" />
                <span className="lens-comments-sr-only">Discuss · </span>
                {thread.entryCount}
              </span>
              {thread.state === "closed" && (
                <span className="lens-comments-preview-closed" data-state="closed" title={closedText}>
                  <CircleCheck aria-hidden="true" className="lens-comments-mark-icon" />
                  <span className="lens-comments-sr-only">{closedText}</span>
                </span>
              )}
              {latest && <>
                <CommentAuthorAvatar
                  author={latest.author}
                  title={latest.author.kind === "reply_door" ? replyDoorAuthorText(latest.author.label) : authorName(latest.author)}
                />
                <span className="lens-comments-sr-only">{authorName(latest.author)}</span>
                <span className="lens-comments-preview-text" title={latest.body}>{latest.body}</span>
              </>}
            </>
          ) : <>
            <span className="lens-comments-state">Discuss · {thread.entryCount}</span>
            {thread.state === "closed" && <span className="lens-comments-state" data-state="closed">{closedText}</span>}
            {latest && <>
              <span className="lens-comments-preview-author"
                title={latest.author.kind === "reply_door" ? replyDoorAuthorText(latest.author.label) : undefined}>
                {authorName(latest.author)}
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
          label={thread.closedReason ? `${thread.alias} closed (${thread.closedReason})` : `${thread.alias} closed`}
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
