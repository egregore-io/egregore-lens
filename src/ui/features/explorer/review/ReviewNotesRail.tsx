import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, MessageSquareReply, PanelRight, PanelsTopLeft, X } from "lucide-react";
import { MentionText, type CommentMentionControl } from "@/ui/features/comments/CommentMentions";
import { ResolvedFold, useAnswersSeen } from "@/ui/features/comments/ResolvedFold";
import { ReviewAvatar } from "./ReviewControls";
import type { ReviewNote } from "./reviewTypes";

/** The open ones, with the resolved ones folded under them, or unfolded ("All"). */
export type ReviewStatusFilter = "All" | "Open";

export function isNoteVisibleInRail(
  note: ReviewNote,
  statusFilter: ReviewStatusFilter,
  authorFilter: string | null,
  knownAuthors?: readonly string[],
): boolean {
  if (statusFilter === "Open" && note.resolved) return false;
  if (
    authorFilter !== null &&
    (!knownAuthors || knownAuthors.includes(authorFilter)) &&
    note.entries[0]?.author !== authorFilter
  ) {
    return false;
  }
  return true;
}

interface RailProps {
  notes: ReviewNote[];
  missingIds?: ReadonlySet<string>;
  activeId: string | null;
  onJump: (id: string) => void;
  onToggleActive?: (id: string) => void;
  statusFilter?: ReviewStatusFilter;
  onStatusFilterChange?: (status: ReviewStatusFilter) => void;
  authorFilter?: string | null;
  onAuthorFilterChange?: (author: string | null) => void;
  inlineDraft?: ReactNode;
  inlineThread?: ReactNode;
  mentions?: CommentMentionControl | null;
  mentionHint?: string;
  pages: number;
  version: number;
  recipientLabel?: string;
  onClose?: () => void;
  placement?: { floating: boolean; toggle?: () => void };
  /** What the notes are called here. */
  title?: string;
  /** The heading over the notes of a page. */
  pageName?: (page: number) => string;
  /** What a row says under itself while its note is shut. */
  underRow?: (note: ReviewNote) => ReactNode;
}

// slice 1: the rail lists notes only. Its footer Send, camera and recipient picker
// are retired; the page's one Send island sends every waiting note.

export function ReviewNotesRail({
  notes,
  missingIds,
  activeId,
  onJump,
  onToggleActive,
  statusFilter,
  onStatusFilterChange,
  authorFilter,
  onAuthorFilterChange,
  inlineDraft,
  inlineThread,
  mentions,
  pages,
  version,
  recipientLabel,
  onClose,
  placement,
  title = "Notes",
  pageName,
  underRow,
}: RailProps) {
  const [localStatus, setLocalStatus] = useState<ReviewStatusFilter>("Open");
  const [localAuthor, setLocalAuthor] = useState<string | null>(null);
  const status = statusFilter ?? localStatus;
  const setStatus = onStatusFilterChange ?? setLocalStatus;
  const author = authorFilter !== undefined ? authorFilter : localAuthor;
  const setAuthor = onAuthorFilterChange ?? setLocalAuthor;
  const activeThreadRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!inlineThread || !activeId) return;
    const el = activeThreadRef.current;
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [inlineThread, activeId]);

  useEffect(() => {
    if (!inlineDraft || !listRef.current) return;
    listRef.current.scrollTop = 0;
  }, [inlineDraft]);

  const authorTypes = new Map<string, "user" | "agent">();
  for (const n of notes) {
    const first = n.entries[0];
    if (first?.author && !authorTypes.has(first.author) && first.authorType) {
      authorTypes.set(first.author, first.authorType);
    }
  }
  const authors = [
    ...new Set(notes.map((n) => n.entries[0]?.author).filter(Boolean)),
  ];
  const filtered = notes.filter((n) => isNoteVisibleInRail(n, "All", author, authors));
  const open = filtered.filter((n) => !n.resolved);
  const resolved = filtered.filter((n) => n.resolved);
  const unfolded = status === "All";
  const opened = unfolded && inlineThread ? resolved.find((n) => n.id === activeId) : undefined;
  const threadOf = (n: ReviewNote) => ({ id: n.id, closedAt: n.closedAt, entries: n.entries.map(({ comment }) => comment) });
  useAnswersSeen(opened ? threadOf(opened) : null);

  const byPage = (listed: readonly ReviewNote[]) =>
    [...new Set(listed.map((n) => n.anchor.page))].sort((a, b) => a - b).map((page) => (
      <section key={page}>
        {(pages > 1 || (pages > 0 && page > pages)) && (
          <h4>
            {pageName ? pageName(page) : pages > 0 && page > pages
              ? `Page ${page} · not in v${version}`
              : `Page ${page}`}
          </h4>
        )}
        {listed
          .filter((n) => n.anchor.page === page)
          .map((n) => {
            const ready =
              !n.resolved &&
              n.state === "ready" &&
              (n.addressedVersion ?? Infinity) <= version;
            let statusLabel = "";
            if (!n.resolved) {
              if (n.state === "working")
                statusLabel =
                  "Waiting for " +
                  (n.agent || recipientLabel || "the agent");
              else if (ready)
                statusLabel = "v" + n.addressedVersion + " ready";
              else if (n.outdated) statusLabel = "outdated";
            }
            const expanded = Boolean(inlineThread && n.id === activeId);
            return (
              <div
                key={n.id}
                className="review-rail-item"
                data-expanded={expanded ? "true" : undefined}
              >
                <button
                  type="button"
                  className="review-row"
                  data-resolved={n.resolved}
                  aria-pressed={activeId === n.id}
                  aria-expanded={inlineThread ? expanded : undefined}
                  onClick={() => {
                    if (expanded && onToggleActive) onToggleActive(n.id);
                    else onJump(n.id);
                  }}
                >
                  <span className="review-number" data-outdated={n.outdated}>
                    {n.number}
                  </span>
                  <span className="review-row-copy">
                    <span className="review-summary">
                      <MentionText text={n.entries[0]?.body ?? ""} candidates={mentions?.candidates ?? []} />
                    </span>
                    {missingIds?.has(n.id) && (
                      <span className="review-row-meta">Not in this version</span>
                    )}
                    <span className="review-row-meta">
                      <ReviewAvatar
                        author={n.entries[0]?.author || ""}
                        authorType={n.entries[0]?.authorType}
                      />
                      {n.entries.length > 1 && (
                        <span
                          className="review-reply-count"
                          title={`${n.entries.length - 1} replies`}
                        >
                          <MessageSquareReply size={12} />
                          {n.entries.length - 1}
                        </span>
                      )}
                      {statusLabel && (
                        <span
                          className="review-state-tag"
                          title={statusLabel}
                        >
                          {statusLabel}
                        </span>
                      )}
                    </span>
                  </span>
                  {n.resolved ? (
                    <Check
                      className="review-resolved"
                      size={14}
                      aria-label="Resolved"
                    />
                  ) : (
                    (n.state === "unsent" || Boolean(n.unsent?.length)) && (
                      <i className="review-unsent" title="Not sent yet" />
                    )
                  )}
                </button>
                {expanded ? null : underRow?.(n)}
                {expanded && (
                  <div className="review-rail-thread" ref={activeThreadRef}>
                    {inlineThread}
                  </div>
                )}
              </div>
            );
          })}
      </section>
    ));

  return (
    <aside className="review-rail" aria-label={title}>
      <ReviewRailHeader title={title} total={notes.length} placement={placement} onClose={onClose}>
        <div className="review-authors">
          {authors.map((by) => (
            <button
              type="button"
              className="review-author-filter"
              key={by}
              title={"Only " + by}
              aria-label={"Only " + by}
              aria-pressed={author === by}
              onClick={() => setAuthor(author === by ? null : by)}
            >
              <ReviewAvatar author={by} authorType={authorTypes.get(by)} />
            </button>
          ))}
        </div>
      </ReviewRailHeader>
      <div className="review-list" ref={listRef}>
        {inlineDraft && (
          <div className="review-rail-draft">{inlineDraft}</div>
        )}
        {byPage(open)}
        <ResolvedFold threads={resolved.map(threadOf)} shown={unfolded} onToggle={() => setStatus(unfolded ? "Open" : "All")}>
          {byPage(resolved)}
        </ResolvedFold>
        {!filtered.length && !inlineDraft && (
          <p className="review-empty">
            {notes.length ? `No ${title.toLowerCase()} match.` : `No ${title.toLowerCase()} yet.`}
          </p>
        )}
      </div>
    </aside>
  );
}

export function useNotesPlacement(desktop: boolean, operator?: string) {
  const key = desktop ? "lens.mockups.notesPlacement:" + JSON.stringify(operator ?? null) : "";
  const [choice, setChoice] = useState<{key: string; floating: boolean}>();
  const floating = (() => {
    if (!key) return false;
    if (choice?.key === key) return choice.floating;
    try { return localStorage.getItem(key) === "float"; }
    catch { return false; }
  })();
  return { floating, toggle: key ? () => {
    setChoice({key, floating: !floating});
    try { localStorage.setItem(key, floating ? "dock" : "float"); }
    catch { /* Keep this view usable when persistence is unavailable. */ }
  } : undefined };
}

export function ReviewRailHeader({ title = "Notes", total, placement, onClose, children, closeLabel = `Close ${title.toLowerCase()}` }: {
  title?: string;
  total: number;
  placement?: RailProps["placement"];
  onClose?: () => void;
  children?: ReactNode;
  closeLabel?: string;
}) {
  const action = `${placement?.floating ? "Dock" : "Float"} ${title.toLowerCase()}`;
  const PlacementIcon = placement?.floating ? PanelRight : PanelsTopLeft;
  return (
    <>
      <header className="review-rail-head">
        {title} <span className="review-count">{total}</span>
        {placement?.toggle && (
          <button type="button" className="review-icon review-rail-placement"
            aria-label={action} title={action} onClick={placement.toggle}>
            <PlacementIcon size={14} aria-hidden="true" />
          </button>
        )}
        {onClose && (
          <button
            type="button"
            className="review-icon review-rail-close"
            aria-label={closeLabel}
            title={closeLabel}
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
        )}
      </header>
      {children ? <div className="review-filters">{children}</div> : null}
    </>
  );
}
