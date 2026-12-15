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
  CircleCheck,
  CircleHelp,
  CircleSlash,
  FileClock,
  Info,
  Lock,
  MessageCircle,
  RadioTower,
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
  Textarea,
  TooltipContent,
  TooltipProvider,
  TooltipRoot,
  TooltipTrigger,
} from "@/ui/design/primitives";
import { shouldSubmitComposerKey } from "@/ui/design/utils/composerKeys";
import { useCommentVoice } from "./commentVoice";
import { CommentMic } from "./CommentMic";
import { Chip } from "@/ui/design/patterns";
import {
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
} from "./commentFormat";
import type { CommentNotice } from "./useCommentThreads";
import type { CommentSendOutcome } from "./sendComment";
import { AuthoredMarkdown } from "@/ui/features/chat/rendering/AuthoredMarkdown";
import { ProjectReferenceScope, ReferenceScope, useReferenceScope } from "@/ui/features/references/ReferenceLink";
import { useProjectReferenceScope } from "@/ui/features/references/useProjectReferenceScope";
import type { ReferenceScope as ReferenceScopeValue } from "@/ui/features/references/references";
import { ProjectFleetLanes } from "@/ui/features/references/ProjectFleetLanes";
import { AgentMark, ReferenceChip } from "@/ui/features/references/chips/ReferenceChip";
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

/** What a host that can send shows on one of the user's comments. */
export type CommentDeliveryControls = {
  nameForRecipient: (recipient: CommentRecipientInput) => string;
  /** Who a send is going to while it is out, else `null`. */
  sendingTo: string | null;
  /**
   * What this panel's Send of the comment came to (Nexus's own answer per recipient, then
   * each name it could not go to), else `null`: the stored rows are shown instead.
   */
  outcomes: readonly CommentSendOutcome[] | null;
};

/** "@triage": a recipient's name as the comment's text would mention it. */
function atName(label: string): string {
  return `@${label.replace(/^@/, "")}`;
}

/** One recipient the comment did not go to, and why (Nexus's error text, or why Lens did not send it). */
function NotSentLine({ who, why, hover }: { who: string; why: string; hover?: string }) {
  const marks = useCommentMarks();
  const summary = `Not sent to ${who}`;
  // `hover`: an id never shown inline (an unknown owner), offered only on hover.
  return (
    <span className="lens-comments-delivery-mark" data-tone="warning" title={hover ?? (marks ? `${summary}: ${why}` : undefined)}>
      <TriangleAlert aria-hidden="true" className="lens-comments-mark-icon" />
      <span>{why ? `${summary}: ${why}` : summary}</span>
    </span>
  );
}

/**
 * A user comment's delivery, in words (C40 rule 4; T-981, Owner 12-10): saved and not sent,
 * the send in progress, then per recipient only what Nexus said: "Sent to @a @b", and for
 * each one it did not reach "Not sent to @c: <Nexus's error text>" (or why Lens did not send
 * it, such as a name that is not a live agent). After a reload the stored rows say the same.
 * There is no Retry: delivery is Nexus's job.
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
  const outcomes = controls?.outcomes ?? null;
  if (outcomes && outcomes.length) {
    const sent = outcomes.filter((outcome) => outcome.ok).map((outcome) => atName(outcome.label));
    const failed = outcomes.filter((outcome) => !outcome.ok);
    return (
      <ul className="lens-comments-delivery" aria-label={`Delivery records for ${entry.alias}`}>
        {sent.length ? (
          <li className="lens-comments-delivery-record">
            <span className="lens-comments-delivery-sent">
              <span aria-hidden="true">✓</span> Sent to {sent.join(" ")}
            </span>
          </li>
        ) : null}
        {failed.map((outcome, index) => (
          <li key={`${outcome.label}\u0000${index}`} className="lens-comments-delivery-record">
            <NotSentLine
              who={outcome.title ? outcome.label : atName(outcome.label)}
              why={outcome.error ?? ""}
              {...(outcome.title ? { hover: outcome.title } : {})}
            />
          </li>
        ))}
      </ul>
    );
  }
  const listed = controls ? entry.delivery.length > 0 : hasRecordedReceipt(entry.delivery);
  if (!listed) {
    return (
      <div className="lens-comments-delivery-row">
        <span className="lens-comments-delivery-mark" title={NOT_SENT_TOOLTIP}>
          <FileClock aria-hidden="true" className="lens-comments-mark-icon" />
          <Word>{NOT_SENT_MARKER}</Word>
        </span>
      </div>
    );
  }
  // The stored record (data only): who it went to and Nexus's recorded answer.
  return (
    <ul className="lens-comments-delivery" aria-label={`Delivery records for ${entry.alias}`}>
      {entry.delivery.map((record) => {
        const displayLabel = agentDisplayName(record.recipientLabel, record.targetId, record.recipient?.kind)
          ?? (record.recipient && controls?.nameForRecipient(record.recipient)) ?? "Agent";
        return (
          <li key={record.snapshotId} className="lens-comments-delivery-record">
            {record.state === "accepted_by_bus" ? (
              <span className="lens-comments-delivery-sent" title={deliveryLine(record, displayLabel)}>
                <span aria-hidden="true">✓</span> Sent to {displayLabel}
              </span>
            ) : record.state === "failed" ? (
              <NotSentLine who={displayLabel} why={record.detail} />
            ) : record.state === "unknown" ? (
              <span title={record.detail || undefined}>
                {deliveryLine(record, displayLabel)}{record.detail ? `: ${record.detail}` : ""}
              </span>
            ) : (
              <span>{deliveryLine(record, displayLabel)}</span>
            )}
          </li>
        );
      })}
    </ul>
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
              <Chip title={recipient.label}>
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
  draftKey?: string;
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
  onChange: (text: string, voiceContext?: import("./commentDrafts").CommentVoiceContext) => void;
  onSend: () => void;
  onCancel?: () => void;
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
  /** @mentions of the project's linked agents (absent: no @ list). */
  mentions?: CommentMentionControl | null;
};

export const CommentComposer = forwardRef<HTMLTextAreaElement, CommentComposerProps>(
  function CommentComposer(
    { draftKey, label, sendLabel, sendText, sendMark, placeholder, value, busy, acknowledgement, onChange, onSend, onCancel, note, sendTitle, onSaveOnly, saveOnlyBusy = false, mentions = null },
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
        {mention.status}
        <div className="lens-comments-composer-row">
          {mention.button}
          <CommentMic field={field.own} scope={draftKey ?? label} value={value}
            busy={onSaveOnly ? saveOnlyBusy : busy} onChange={onChange} />
          {!sendText && <span className="lens-comments-hint">Ctrl+Enter</span>}
          {onCancel ? (
            <Button variant="ghost" size="xs" onClick={onCancel}>
              Cancel
            </Button>
          ) : null}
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
export function CommentCardEntry({ entry, delivery, action, ticket }: { ticket?: boolean; entry: CommentEntryView; delivery?: ReactNode; action?: ReactNode }) {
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
      {!ticket && <CommentAuthorAvatar author={author} evidence={entry} openOnClick />}
      <div className="lens-comments-card-entry-body">
        <div className="lens-comments-card-entry-head">
          <CommentAuthorPeek author={author} evidence={entry} openOnClick>
            {ticket && author.kind === "agent" ? (
              <ReferenceChip as="span" kind="agent" written={name} label={name}
                mark={<AgentMark name={author.id || name} />} title={name} />
            ) : (
              <span className="lens-comments-author">
                {ticket && <CommentAuthorAvatar author={author} />}{name}
              </span>
            )}
          </CommentAuthorPeek>
          {ticket && <span className="lens-comments-card-kind">Comment</span>}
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
                {ticket ? new Date(entry.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }) : rel}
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
        {action}
      </div>
    </li>
  );
}

export type CommentReplyLineProps = {
  draftKey?: string;
  voiceScope?: string;
  label: string;
  /** The send's accessible name: who it goes to. */
  sendLabel: string;
  /** Its hover text. */
  sendTitle?: string;
  /** No one to send to: the action saves the comment here only. */
  saves: boolean;
  placeholder: string;
  value: string;
  busy: boolean;
  acknowledgement: string | null;
  onChange: (text: string, voiceContext?: import("./commentDrafts").CommentVoiceContext) => void;
  onSend: () => void;
  onCancel?: () => void;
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
 * composers; this only draws it: the comment goes to the agents it @mentions plus the
 * owner (Owner 12-10); a send that only saves says "Save".
 */
export const CommentReplyLine = forwardRef<HTMLTextAreaElement, CommentReplyLineProps>(
  function CommentReplyLine(
    { draftKey, voiceScope, label, sendLabel, sendTitle, saves, placeholder, value, busy, acknowledgement, onChange, onSend, onCancel, note, onSaveOnly, saveOnlyBusy = false, mentions = null },
    ref,
  ) {
    const field = useFieldRef(ref);
    const mention = useCommentMentions({ control: mentions, value, onChange, fieldRef: field.own });
    const canSend = Boolean(value.trim()) && !busy;
    const Voice = useCommentVoice();
    const [preview, setPreview] = useState("");
    const enableVoice = voiceScope && Voice && !busy && !value.trim();
    const owner = useMemo(() => ({}), [Voice, voiceScope, busy, value]);
    const currentOwner = useRef(owner);
    currentOwner.current = owner;
    const send = (
      <Button
        size={saves ? "xs" : "icon-sm"}
        variant="primary"
        className="lens-comments-send"
        disabled={!canSend}
        aria-label={sendLabel}
        title={sendTitle ?? sendLabel}
        onClick={onSend}
      >
        {saves ? <span>Save</span> : <Send aria-hidden="true" className="lens-comments-mark-icon" />}
      </Button>
    );
    const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (mention.handleKeyDown(event)) return;
      if (!shouldSubmitComposerKey(event, "mod-enter")) return;
      event.preventDefault();
      if (canSend) onSend();
    };
    return (
      <div className="lens-comments-reply">
        <div className="lens-comments-reply-row">
          {mention.list(
            <Textarea
              ref={field.set}
              className="lens-comments-input lens-comments-reply-input"
              aria-label={label}
              placeholder={enableVoice && preview ? preview : placeholder}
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
          {!enableVoice && <CommentMic field={field.own} scope={draftKey ?? label} value={value}
            busy={onSaveOnly ? saveOnlyBusy : busy} onChange={onChange} />}
          {enableVoice && Voice ? (
            <Voice key={voiceScope} fallback={send} capture={() => {
              const el = field.own.current;
              if (!el || el.value !== value) return null;
              const current = () => currentOwner.current === owner && el.isConnected &&
                field.own.current === el && el.value === value;
              return {
                before: "", after: "", collapsed: true, current,
                preview: text => { if (!text || current()) setPreview(text); },
                replace: (text, voiceContext) => {
                  if (!current()) return false;
                  onChange(text, voiceContext);
                  return true;
                },
              };
            }} />
          ) : send}
        </div>
        {mention.status}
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
  expandedConversation = false,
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
  expandedConversation?: boolean;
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
  if (expandedConversation) {
    return (
      <article className="lens-comments-conversation" aria-label={`Comment thread ${thread.alias}`}>
        <div className="lens-comments-thread-actions">
          {thread.state === "closed" && <span>{closedText}</span>}
          {actions}{previewActions}
        </div>
        {body}
        {feedback}
        {composer}
      </article>
    );
  }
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
