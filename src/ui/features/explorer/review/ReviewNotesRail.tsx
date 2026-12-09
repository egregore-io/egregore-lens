import { useEffect, useRef, useState, type ReactNode } from "react";
import { Camera, CameraOff, Check, MessageSquareReply, Send, X } from "lucide-react";
import type { CommentMentionControl } from "@/ui/features/comments/CommentMentions";
import { ReviewAvatar } from "./ReviewControls";
import { extractNoteMentions } from "./reviewMentions";
import type { ReviewNote, ReviewSendOptions } from "./reviewTypes";

export type ReviewStatusFilter = "All" | "Open" | "Resolved";

export function isNoteVisibleInRail(
  note: ReviewNote,
  statusFilter: ReviewStatusFilter,
  authorFilter: string | null,
  knownAuthors?: readonly string[],
): boolean {
  if (statusFilter === "Open" && note.resolved) return false;
  if (statusFilter === "Resolved" && !note.resolved) return false;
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
  sendable: number;
  recipientLabel?: string;
  recipientPicker?: ReactNode;
  disabledReason?: string;
  visibleOnly?: boolean;
  /** T-1128: show the opt-in screenshot toggle beside Send. */
  screenshotOption?: boolean;
  onClose?: () => void;
  onSend: (options: ReviewSendOptions) => void;
}

export function ReviewNotesRail({
  notes,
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
  mentionHint,
  pages,
  version,
  sendable,
  recipientLabel,
  recipientPicker,
  disabledReason,
  visibleOnly,
  screenshotOption,
  onClose,
  onSend,
}: RailProps) {
  const [includeScreenshot, setIncludeScreenshot] = useState(false);
  const [localStatus, setLocalStatus] = useState<ReviewStatusFilter>("All");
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
  const openCount = notes.filter((n) => !n.resolved).length;
  const counts = {
    All: notes.length,
    Open: openCount,
    Resolved: notes.length - openCount,
  };
  const filtered = notes.filter((n) =>
    isNoteVisibleInRail(n, status, author, authors),
  );
  const pageNumbers = [...new Set(filtered.map((n) => n.anchor.page))].sort(
    (a, b) => a - b,
  );
  const mentionAware = Boolean(mentions || mentionHint);

  return (
    <aside className="review-rail" aria-label="Notes">
      <header className="review-rail-head">
        Notes <span className="review-count">{notes.length}</span>
        {onClose && (
          <button
            type="button"
            className="review-icon review-rail-close"
            aria-label="Close notes"
            title="Close notes"
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
        )}
      </header>
      <div className="review-filters">
        <div className="review-segments" role="group" aria-label="Status">
          {(["All", "Open", "Resolved"] as const).map((s) => (
            <button
              type="button"
              key={s}
              aria-pressed={s === status}
              onClick={() => setStatus(s)}
            >
              {s}
              {s !== "All" && " " + counts[s]}
            </button>
          ))}
        </div>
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
      </div>
      <div className="review-list" ref={listRef}>
        {inlineDraft && (
          <div className="review-rail-draft">{inlineDraft}</div>
        )}
        {pageNumbers.map((page) => (
          <section key={page}>
            {(pages > 1 || (pages > 0 && page > pages)) && (
              <h4>
                {pages > 0 && page > pages
                  ? `Page ${page} · not in v${version}`
                  : `Page ${page}`}
              </h4>
            )}
            {filtered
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
                const noteMentions = mentionAware
                  ? extractNoteMentions(n.entries, mentions?.candidates ?? [])
                  : [];
                const showNotSentYet = Boolean(
                  mentionAware &&
                    !n.resolved &&
                    n.state === "unsent" &&
                    noteMentions.length > 0,
                );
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
                          {n.entries[0]?.body}
                        </span>
                        {(noteMentions.length > 0 || showNotSentYet) && (
                          <span className="review-note-mentions">
                            {noteMentions.map((mention) => (
                              <span
                                className="review-mention-chip"
                                key={mention.label}
                              >
                                @{mention.label}
                              </span>
                            ))}
                            {showNotSentYet && (
                              <span
                                className="review-not-sent-badge"
                                title="Saved here — not sent to an agent yet."
                              >
                                Not sent yet
                              </span>
                            )}
                          </span>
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
                        !mentionAware &&
                        n.state === "unsent" && (
                          <i className="review-unsent" title="Not sent yet" />
                        )
                      )}
                    </button>
                    {expanded && (
                      <div className="review-rail-thread" ref={activeThreadRef}>
                        {inlineThread}
                      </div>
                    )}
                  </div>
                );
              })}
          </section>
        ))}
        {!filtered.length && !inlineDraft && (
          <p className="review-empty">
            {notes.length ? "No notes match." : "No notes yet."}
          </p>
        )}
      </div>
      <footer>
        <button
          type="button"
          className="review-action is-primary"
          disabled={!sendable || !!disabledReason}
          title={
            disabledReason ||
            (sendable
              ? visibleOnly ? "Send notes with pins visible on the document" : "Send open notes for revision"
              : "Nothing new to send")
          }
          onClick={() => {
            onSend({ includeScreenshot: Boolean(screenshotOption && includeScreenshot) });
            // One send, one choice: the next send starts without a screenshot again.
            setIncludeScreenshot(false);
          }}
        >
          <Send size={14} />
          {visibleOnly
            ? recipientLabel ? `Send visible notes to ${recipientLabel}` : "Send visible notes…"
            : recipientLabel
            ? `Send${sendable ? " " + sendable : ""} to ${recipientLabel}`
            : `Send${sendable ? " " + sendable : ""} ${sendable === 1 ? "note" : "notes"}…`}
        </button>
        {screenshotOption ? (
          <button
            type="button"
            className="review-icon review-screenshot-toggle"
            aria-label="Include screenshot"
            aria-pressed={includeScreenshot}
            title={includeScreenshot
              ? "Screenshot on: this send includes the visible page"
              : "Screenshot off: send comments only. Click to include the visible page"}
            disabled={!!disabledReason}
            onClick={() => setIncludeScreenshot((on) => !on)}
          >
            {includeScreenshot ? <Camera size={15} aria-hidden="true" /> : <CameraOff size={15} aria-hidden="true" />}
          </button>
        ) : null}
        {recipientPicker}
      </footer>
    </aside>
  );
}
