import { timeParts } from "@/ui/design/utils/dayClock";
import { agentFaceSeed } from "@/lib/ticketOwnerDisplay";
import "./ActionBoardUpdates.css";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Cog,
  Plus,
  ShieldCheck,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Identicon,
  Input,
} from "@/ui/design/primitives";
import { isImeComposing } from "@/ui/design/utils/composerKeys";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { CommentThreads, FileChip, MarkdownPathLink, PersonChip, PeekFor, ReferenceText, type CommentThreadsProps } from "@/ui/extensions/host";
import type { ActionItemUpdate } from "@/runtime/types/projects";
import { backendRefusalText, useActionItemUpdates } from "./actionBoardStore";
import { MANUAL_UPDATE_KINDS, updateKindSpec } from "./ActionBoardLatestUpdateMark";
import { useUpdateText } from "./useActionBoardDraft";
import { usePhoneBoard } from "./usePhoneBoard";
import { TicketOwnerNamesSource, useTicketOwnerDisplay } from "./ticketOwnerNames";
import { formatActorDisplay, formatUpdateSummary, isCommitHash, isLegacyCliDuplicateNote, type ActionItem } from "./actionBoardModel";

const DEFAULT_VISIBLE_UPDATES = 3;

const EXTRA_TRANSPORT_PREFIX_RE = /^(?:IPC error:\s*|Bridge error:\s*)+/i;

export function cleanUpdateError(raw: unknown): string {
  let cleaned = backendRefusalText(raw).trim();
  for (let i = 0; i < 3; i += 1) {
    const next = backendRefusalText(cleaned.replace(EXTRA_TRANSPORT_PREFIX_RE, "")).trim();
    if (next === cleaned) break;
    cleaned = next;
  }
  return cleaned && cleaned !== "unknown error" ? cleaned : "Could not load updates.";
}

export function formatExactTimestamp(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  try {
    return new Intl.DateTimeFormat(undefined, {
      weekday: "short",
      day: "2-digit",
      month: "short",
      year: "numeric",
      ...timeParts({ hour: "2-digit", minute: "2-digit", hour12: false }),
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString();
  }
}

export function parseFindingsInput(raw: string): string[] {
  return raw
    .split(/[;,\n]+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function UpdateEntryRow({
  entry,
  phone,
  projectId,
  findingsOpen,
  onToggleFindings,
}: {
  entry: ActionItemUpdate;
  phone: boolean;
  projectId: string | null;
  findingsOpen: boolean;
  onToggleFindings: () => void;
}) {
  const spec = updateKindSpec(entry.kind);
  const isAuto = entry.auto || Boolean(spec.auto);
  const Icon = spec.Icon;
  const age = formatRelativeTime(entry.createdAt);
  const exact = formatExactTimestamp(entry.createdAt);
  const findingCount = entry.findings.length;
  // (real-app D): an owner change names the owner, never the stored id.
  const ownerDisplay = useTicketOwnerDisplay();
  const line = formatUpdateSummary(
    entry.kind,
    entry.body,
    (id) => ownerDisplay(projectId, id),
    { egregoreProjectId: projectId ?? "" },
  );
  const actor = formatActorDisplay(entry.author, (id) => ownerDisplay(projectId, id));

  return (
    <li
      className={cn("lens-upd-entry", spec.className, isAuto && "lens-upd-entry-auto")}
      data-update-kind={entry.kind}
      data-update-auto={isAuto ? "true" : undefined}
    >
      <span
        className={cn("lens-upd-mark", spec.className, isAuto && "lens-upd-mark-sys")}
        title={spec.label}
        aria-label={spec.label}
      >
        <Icon aria-hidden="true" className="lens-upd-icon" />
      </span>
      <div className="lens-upd-body">
        {phone && actor.name && <strong className="lens-board-mobile-author" title={actor.title}>{actor.name}</strong>}
        <div className="lens-upd-line">
          <span title={line.title}>
            <ReferenceText text={line.text} code projectId={projectId} />
          </span>
          {findingCount > 0 ? (
            <button
              type="button"
              className="lens-upd-ffold"
              aria-expanded={findingsOpen}
              title={findingsOpen ? "Hide findings" : "Show findings"}
              onClick={onToggleFindings}
            >
              <ChevronRight aria-hidden="true" className="lens-upd-icon-xs lens-upd-ffold-chevron" />
              <span>{findingCount === 1 ? "1 finding" : `${findingCount} findings`}</span>
            </button>
          ) : null}
        </div>
        {findingCount > 0 && findingsOpen ? (
          <ol className="lens-upd-flist" aria-label="Findings">
            {entry.findings.map((finding, idx) => (
              <li key={idx}>
                <ReferenceText text={finding} code projectId={projectId} />
              </li>
            ))}
          </ol>
        ) : null}
      </div>
      {isAuto || !actor.name ? (
        <span className="lens-upd-sys-avatar" title={actor.name || "Automatic"}>
          <Cog aria-hidden="true" className="lens-upd-icon-xs" />
        </span>
      ) : (
        <PeekFor openOnClick person={{ name: actor.name, role: "Update author", projectId }}>
          <span className="lens-upd-avatar" title={actor.title || actor.name}>
            <Identicon seed={agentFaceSeed(actor.name, entry.author)} className="lens-upd-avatar-mark" />
          </span>
        </PeekFor>
      )}
      <span className="lens-upd-age" title={exact || age}>
        {age}
      </span>
    </li>
  );
}

export function ActionBoardUpdates({ item, composeOnly }: { composeOnly?: boolean; item: Pick<ActionItem, "id" | "ref" | "egregoreProjectId"> }) {
  const phone = usePhoneBoard();
  const [showAll, setShowAll] = useState(false);
  const [expandedFindings, setExpandedFindings] = useState<Record<string, boolean>>({});
  const { text, change, posted } = useUpdateText(item.id);
  const { kind, body, findings: findingsText } = text;
  // Text that is waiting is in sight when the ticket opens again.
  const [composing, setComposing] = useState(() => Boolean(body || findingsText));
  const focusNext = useRef(false);
  const { updates: rawUpdates, loading, error, addUpdate } = useActionItemUpdates(composeOnly && !composing ? null : item.id);
  const updates = rawUpdates.filter((entry) => !isLegacyCliDuplicateNote(entry));
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const activeItemIdRef = useRef(item.id);
  const submitGenRef = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const waiting = useRef(false);
  waiting.current = Boolean(body || findingsText);

  useEffect(() => {
    activeItemIdRef.current = item.id;
    submitGenRef.current += 1;
    setShowAll(false);
    setExpandedFindings({});
    setComposing(waiting.current);
    setSubmitting(false);
    setSubmitError(null);
  }, [item.id]);

  // Text from before a restart comes a moment later, and is in sight like any other that waits.
  const typedHere = useRef(false);
  useEffect(() => { typedHere.current = false; }, [item.id]);
  useEffect(() => {
    if (body && !typedHere.current) setComposing(true);
  }, [body]);

  useEffect(() => {
    if (composing && focusNext.current) {
      focusNext.current = false;
      inputRef.current?.focus({ preventScroll: true });
    }
  }, [composing]);

  const submit = async () => {
    const trimmed = body.trim();
    if (!trimmed || submitting) return;
    const targetItemId = item.id;
    const gen = ++submitGenRef.current;
    const findings = kind === "held" ? parseFindingsInput(findingsText) : [];
    setSubmitting(true);
    setSubmitError(null);
    try {
      await addUpdate({
        kind,
        body: trimmed,
        ...(findings.length > 0 ? { findings } : {}),
        source: "ui",
      });
      posted(text);
      if (activeItemIdRef.current !== targetItemId || submitGenRef.current !== gen) return;
      setComposing(false);
    } catch (err) {
      if (activeItemIdRef.current !== targetItemId || submitGenRef.current !== gen) return;
      setSubmitError(cleanUpdateError(err));
    } finally {
      if (activeItemIdRef.current === targetItemId && submitGenRef.current === gen) {
        setSubmitting(false);
      }
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setComposing(false);
      setSubmitError(null);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      void submit();
    }
  };

  const selectedSpec = updateKindSpec(kind);
  const SelectedIcon = selectedSpec.Icon;
  const visibleUpdates = showAll ? updates : updates.slice(0, DEFAULT_VISIBLE_UPDATES);
  const hiddenCount = Math.max(0, updates.length - visibleUpdates.length);

  return (
    <section className="lens-task-section lens-upd-sec" aria-label="Updates">
      <TicketOwnerNamesSource projectIds={[item.egregoreProjectId]} />
      <header className="lens-task-section-head lens-upd-head">
        <span className="lens-task-section-label">{composeOnly ? "Progress" : "Updates"}</span>
        {!composeOnly && updates.length > 0 ? <span className="lens-task-count">{updates.length}</span> : null}
        <button
          type="button"
          className="lens-upd-add"
          title="Write an update"
          onClick={() => {
            setSubmitError(null);
            focusNext.current = !composing;
            setComposing((open) => !open);
          }}
        >
          <Plus aria-hidden="true" className="lens-upd-icon" />
          <span>update</span>
        </button>
      </header>

      {error ? (
        <p className="lens-upd-error" role="alert">
          {cleanUpdateError(error)}
        </p>
      ) : null}

      {composing ? (
        <div className="lens-upd-composer">
          <div className="lens-upd-composer-row">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className={cn("lens-upd-kpick", selectedSpec.className)}
                  aria-label={`Update kind: ${selectedSpec.label}`}
                  title={selectedSpec.label}
                  disabled={submitting}
                >
                  <SelectedIcon aria-hidden="true" className="lens-upd-icon" />
                  <span className="lens-upd-kpick-label">{selectedSpec.shortLabel}</span>
                  <ChevronDown aria-hidden="true" className="lens-upd-icon-xs" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                {MANUAL_UPDATE_KINDS.map((option) => {
                  const optSpec = updateKindSpec(option);
                  const OptIcon = optSpec.Icon;
                  return (
                    <DropdownMenuItem
                      key={option}
                      className="lens-upd-kpick-item"
                      onSelect={() => change({ kind: option })}
                    >
                      <span className={cn("lens-upd-mark lens-upd-mark-mini", optSpec.className)}>
                        <OptIcon aria-hidden="true" className="lens-upd-icon" />
                      </span>
                      <span>{optSpec.label}</span>
                    </DropdownMenuItem>
                  );
                })}
              </DropdownMenuContent>
            </DropdownMenu>

            <Input
              bare
              ref={inputRef}
              type="text"
              className="lens-upd-input"
              aria-label="Write an update"
              placeholder={phone ? "Add an update…" : "Write a one-line progress update..."}
              value={body}
              disabled={submitting}
              onChange={(event) => { typedHere.current = true; change({ body: event.target.value }); }}
              onKeyDown={handleKeyDown}
            />

            {phone ? (
              <button type="button" className="lens-board-mobile-post" aria-label="Post update"
                disabled={submitting || !body.trim()} onClick={() => void submit()}>
                <ArrowUp aria-hidden="true" size={20} />
              </button>
            ) : <span className="lens-upd-hint" aria-hidden="true">
              <kbd className="lens-upd-kbd">Enter</kbd>
              <span className="lens-upd-hint-text">posts</span>
            </span>}
          </div>

          {kind === "held" ? (
            <Input
              bare
              type="text"
              className="lens-upd-findings-input"
              aria-label="Held findings"
              placeholder="Optional findings (separate with semicolons or commas)"
              value={findingsText}
              disabled={submitting}
              onChange={(event) => change({ findings: event.target.value })}
              onKeyDown={handleKeyDown}
            />
          ) : null}

          {submitError ? (
            <p className="lens-upd-error" role="alert">
              {submitError}
            </p>
          ) : null}
        </div>
      ) : null}

      {loading && updates.length === 0 && !error ? (
        <p className="lens-upd-loading" role="status">
          Loading updates
        </p>
      ) : null}

      {!composeOnly && visibleUpdates.length > 0 ? (
        <ul className="lens-upd-log" aria-label="Updates">
          {visibleUpdates.map((entry) => (
            <UpdateEntryRow
              key={entry.id}
              entry={entry}
              phone={phone}
              projectId={item.egregoreProjectId || null}
              findingsOpen={Boolean(expandedFindings[entry.id])}
              onToggleFindings={() =>
                setExpandedFindings((prev) => ({ ...prev, [entry.id]: !prev[entry.id] }))
              }
            />
          ))}
        </ul>
      ) : null}

      {!composeOnly && hiddenCount > 0 ? (
        <button
          type="button"
          className="lens-upd-more"
          title="Show the whole log"
          onClick={() => setShowAll(true)}
        >
          <ChevronDown aria-hidden="true" className="lens-upd-icon-xs" />
          <span>{hiddenCount} earlier</span>
        </button>
      ) : showAll && updates.length > DEFAULT_VISIBLE_UPDATES ? (
        <button
          type="button"
          className="lens-upd-more"
          title="Show latest three"
          onClick={() => setShowAll(false)}
        >
          <ChevronRight aria-hidden="true" className="lens-upd-icon-xs" />
          <span>Show fewer</span>
        </button>
      ) : null}
    </section>
  );
}

function isDiscussionEmptyAndReady(container: HTMLElement | null): boolean {
  if (!container) return false;
  const section = container.querySelector<HTMLElement>(".lens-comments");
  if (!section) return false;
  if (section.getAttribute("data-empty") !== "true") return false;
  if (section.querySelector('.lens-comments-empty[role="status"]')) return false;
  if (
    section.querySelector(
      '[role="alert"], .lens-comments-unavailable, .lens-comments-store-readonly, .lens-comments-notice',
    )
  ) {
    return false;
  }
  return true;
}

type RecordedReview = NonNullable<ActionItem["activeReview"]>;

function reviewNote(review: RecordedReview | null | undefined) {
  if (review?.verdict !== "PASS" && review?.verdict !== "HOLD") return null;
  const { reviewerId, round, verdict } = review;
  const receipt = review.receipt && !isCommitHash(review.receipt) ? review.receipt : null;
  const badge = [verdict, round ? `R${round}` : "", reviewerId ? `@${reviewerId.replace(/^@/, "")}` : ""]
    .filter(Boolean).join(" · ");
  return (
    <article className="ticket-review-note" aria-label="Review note">
      <div className="lens-comments-card-entry-head">
        {reviewerId && <PersonChip name={reviewerId} />}
        <span className="lens-comments-card-kind">Review note</span>
      </div>
      <div>
        {receipt && !/^https?:\/\//i.test(receipt) ? (
          <FileChip path={receipt} written={receipt} documentKind="review" verdict={verdict}
            reviewer={reviewerId ?? undefined} round={round} />
        ) : (
          <span className="ticket-review-badge">
            <ShieldCheck aria-hidden="true" />
            {receipt ? <MarkdownPathLink href={receipt}>{badge}</MarkdownPathLink> : badge}
          </span>
        )}
      </div>
    </article>
  );
}

/**
 * The ticket's Discussion (A-135 and A-136): a comment thread with its
 * composer always in view. With no comment yet, a one-line head says so
 * ("Discussion 0 · No comments yet") above the composer; nothing has to be
 * opened before writing.
 */
export function ActionBoardDiscussion({ review, ...props }: CommentThreadsProps & { review?: ActionItem["activeReview"] }) {
  const note = props.onOwnPage ? reviewNote(review) : null;
  const subjectKey = props.subject.kind === "task" ? props.subject.taskId : props.subject.kind;
  const [emptyReady, setEmptyReady] = useState(false);
  const hostRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const node = hostRef.current;
    if (!node) return;
    const sync = () => setEmptyReady(isDiscussionEmptyAndReady(node));
    sync();
    if (typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(sync);
    observer.observe(node, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-empty"],
    });
    return () => observer.disconnect();
  }, [subjectKey]);

  return (
    <>
      {emptyReady ? (
        <section className="lens-task-section lens-upd-disc-empty" aria-label="Discussion">
          <div className="lens-upd-disc-one">
            <span className="lens-task-section-label">{props.onOwnPage ? "Comments" : "Discussion"}</span>
            <span className="lens-upd-disc-count" aria-label={note ? "One review note" : "No comments"}>{note ? 1 : 0}</span>
            {!note && <span className="lens-upd-disc-faint">No comments yet.</span>}
          </div>
        </section>
      ) : null}
      <div ref={hostRef}>
        <CommentThreads {...props} cardNote={note} />
      </div>
    </>
  );
}
