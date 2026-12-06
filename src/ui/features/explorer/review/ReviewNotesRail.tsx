import { useState, type ReactNode } from "react";
import { Check, MessageSquareReply, Send, X } from "lucide-react";
import { ReviewAvatar } from "./ReviewControls";
import type { ReviewNote } from "./reviewTypes";

interface RailProps {
  notes: ReviewNote[];
  activeId: string | null;
  onJump: (id: string) => void;
  pages: number;
  version: number;
  sendable: number;
  recipientLabel?: string;
  recipientPicker?: ReactNode;
  disabledReason?: string;
  visibleOnly?: boolean;
  onClose?: () => void;
  onSend: () => void;
}

export function ReviewNotesRail({
  notes,
  activeId,
  onJump,
  pages,
  version,
  sendable,
  recipientLabel,
  recipientPicker,
  disabledReason,
  visibleOnly,
  onClose,
  onSend,
}: RailProps) {
  const [status, setStatus] = useState<"All" | "Open" | "Resolved">("All");
  const [author, setAuthor] = useState<string | null>(null);
  const authors = [
    ...new Set(notes.map((n) => n.entries[0]?.author).filter(Boolean)),
  ];
  const openCount = notes.filter((n) => !n.resolved).length;
  const counts = {
    All: notes.length,
    Open: openCount,
    Resolved: notes.length - openCount,
  };
  const filtered = notes.filter(
    (n) =>
      (status === "All" || n.resolved === (status === "Resolved")) &&
      (!author || !authors.includes(author) || n.entries[0]?.author === author),
  );
  const pageNumbers = [...new Set(filtered.map((n) => n.anchor.page))].sort(
    (a, b) => a - b,
  );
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
              <ReviewAvatar author={by} />
            </button>
          ))}
        </div>
      </div>
      <div className="review-list">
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
                return (
                  <button
                    type="button"
                    key={n.id}
                    className="review-row"
                    data-resolved={n.resolved}
                    aria-pressed={activeId === n.id}
                    onClick={() => onJump(n.id)}
                  >
                    <span className="review-number" data-outdated={n.outdated}>
                      {n.number}
                    </span>
                    <span className="review-row-copy">
                      <span className="review-summary">
                        {n.entries[0]?.body}
                      </span>
                      <span className="review-row-meta">
                        <ReviewAvatar author={n.entries[0]?.author || ""} />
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
                      n.state === "unsent" && (
                        <i className="review-unsent" title="Not sent yet" />
                      )
                    )}
                  </button>
                );
              })}
          </section>
        ))}
        {!filtered.length && (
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
          onClick={onSend}
        >
          <Send size={14} />
          {visibleOnly
            ? recipientLabel ? `Send visible notes to ${recipientLabel}` : "Send visible notes…"
            : recipientLabel
            ? `Send${sendable ? " " + sendable : ""} to ${recipientLabel}`
            : `Send${sendable ? " " + sendable : ""} ${sendable === 1 ? "note" : "notes"}…`}
        </button>
        {recipientPicker}
      </footer>
    </aside>
  );
}
