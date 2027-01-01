// Send bar for a file's waiting comments (matching file-ownership-v1.html;
// simplified).
//
// Shows when a file has waiting (saved, never sent) comments or just sent some:
// - Agent owner shows the combined audience. Each comment uses its own recipients.
// - Human owner (Operator): "Save N notes for Operator" (local only, zero agent ping)
// - Unassigned: no-owner guard with optional "Assign PM @pm" + "Pick owner"
import "./file-ownership.css";
import { useState } from "react";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/design/primitives";
import type { CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import type {
  CommentFileOwnershipView,
  CommentFileOwnerView,
} from "@/ports/comments/CommentsPort";
import { FileOwnerMenuContent } from "./FileOwnerChip";
import { formatOwnerDisplay, type FileLastSend } from "./useFileOwnership";
import { isLiveTarget } from "./sendComment";

export type FileOwnershipBarProps = {
  ownership: CommentFileOwnershipView | null;
  ownerTarget: CommentDeliveryTarget | null;
  pmTarget: CommentDeliveryTarget | null;
  targets?: readonly CommentDeliveryTarget[];
  pmLinkId?: string | null;
  allowHandleOnlyOwnerResolution?: boolean;
  autoPickReason?: string | null;
  saving?: boolean;
  unsentCount: number;
  unsentTo?: readonly string[];
  lastSend: FileLastSend | null;
  sending: boolean;
  sendError: string | null;
  ownerError: string | null;
  canSend: boolean;
  onSend: () => void;
  onSaveLocalForHuman: () => void;
  onAssignPm: () => void;
  onOpenOwnerPicker: () => void;
  onSelectOwner?: (owner: CommentFileOwnerView | null) => void;
};

export function FileOwnershipBar({
  ownership,
  ownerTarget,
  pmTarget,
  targets = [],
  pmLinkId = null,
  allowHandleOnlyOwnerResolution = true,
  autoPickReason = null,
  saving = false,
  unsentCount,
  unsentTo,
  lastSend,
  sending,
  sendError,
  ownerError,
  canSend,
  onSend,
  onSaveLocalForHuman,
  onAssignPm,
  onOpenOwnerPicker,
  onSelectOwner,
}: FileOwnershipBarProps) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const showErrorOnly = unsentCount === 0 && !lastSend && Boolean(ownerError || sendError);
  if (unsentCount === 0 && !lastSend && !showErrorOnly) return null;

  const owner = ownership?.owner ?? null;
  const display = formatOwnerDisplay(owner);
  const plural = unsentCount === 1 ? "comment" : "comments";
  const draftWord = unsentCount === 1 ? "draft" : "drafts";
  const noteWord = unsentCount === 1 ? "note" : "notes";

  const renderPickOwnerControl = () => {
    const label = `Pick owner to send ${unsentCount} ${plural}`;
    if (!onSelectOwner) {
      return (
        <button
          type="button"
          className="lens-file-batch-btn"
          data-variant="warning"
          onClick={onOpenOwnerPicker}
        >
          {label}
        </button>
      );
    }
    return (
      <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            className="lens-file-batch-btn"
            data-variant="warning"
            disabled={saving}
          >
            {label}
          </button>
        </PopoverTrigger>
        <PopoverContent
          align="end"
          sideOffset={6}
          className="lens-file-owner-popover"
          aria-label="Pick file owner"
        >
          <FileOwnerMenuContent
            ownership={ownership}
            targets={targets}
            pmLinkId={pmLinkId}
            allowHandleOnly={allowHandleOnlyOwnerResolution}
            autoPickReason={autoPickReason}
            error={ownerError}
            onChoose={(next) => {
              setPickerOpen(false);
              onSelectOwner(next);
            }}
          />
        </PopoverContent>
      </Popover>
    );
  };

  if (showErrorOnly) {
    return (
      <div className="lens-file-batch-bar" data-state="unassigned" role="alert">
        <span className="lens-file-batch-error">{ownerError ?? sendError}</span>
      </div>
    );
  }

  if (lastSend && (unsentCount === 0 || lastSend.humanLocal)) {
    if (lastSend.humanLocal) {
      const sentNotePlural = lastSend.count === 1 ? "note" : "notes";
      return (
        <div className="lens-file-batch-bar" data-state="sent" role="status">
          <div className="lens-file-batch-meta">
            <span className="lens-file-batch-badge">{`Saved ${lastSend.count} local ${sentNotePlural}`}</span>
            <Reason>{`Stored locally for ${lastSend.ownerLabel} (no Nexus send)`}</Reason>
          </div>
        </div>
      );
    }
    return (
      <div className="lens-file-batch-bar" data-state="sent" role="status">
        <FileSendOutcomes lastSend={lastSend} />
      </div>
    );
  }

  // Unassigned owner guard
  if (!owner) {
    const pmName = pmTarget ? `@${pmTarget.label.replace(/^@/, "").trim()}` : null;
    return (
      <div className="lens-file-batch-bar" data-state="unassigned">
        <div className="lens-file-batch-meta">
          <span className="lens-file-batch-badge">
            {unsentCount} {draftWord} · no owner
          </span>
          <Reason>
            {pmName
              ? `Comments never drop silently — pick an owner or fallback PM ${pmName}`
              : "Comments never drop silently — pick an owner before sending"}
          </Reason>
        </div>
        <div className="lens-file-batch-actions">
          {pmTarget && pmName ? (
            <button type="button" className="lens-file-batch-btn" onClick={onAssignPm}>
              Assign PM {pmName}
            </button>
          ) : null}
          {renderPickOwnerControl()}
        </div>
        {ownerError || sendError ? (
          <div className="lens-file-batch-error" role="alert">
            {ownerError ?? sendError}
          </div>
        ) : null}
      </div>
    );
  }

  // Human owner (Operator): local save only, never pings an agent
  if (owner.kind === "human") {
    return (
      <div className="lens-file-batch-bar" data-state="draft">
        <div className="lens-file-batch-meta">
          <span className="lens-file-batch-badge">
            {unsentCount} {draftWord}
          </span>
          <span className="lens-file-batch-provenance" title={`Owner is ${display} (human) — saves locally, no agent ping`}>
            Owner is <strong>{display}</strong> (human) — saves locally, no agent ping
          </span>
        </div>
        <div className="lens-file-batch-actions">
          <button
            type="button"
            className="lens-file-batch-btn"
            data-variant="good"
            onClick={onSaveLocalForHuman}
          >
            Save {unsentCount} {noteWord} for {display}
          </button>
        </div>
        {ownerError ? (
          <div className="lens-file-batch-error" role="alert">
            {ownerError}
          </div>
        ) : null}
      </div>
    );
  }

    // Agent owner: each waiting comment goes to the owner plus whom it @mentions, resolved at
  // the click. An owner that is not a live agent now gets nothing (said so); the comments
  // still go to whom they mention.
  const ownerLive = Boolean(ownerTarget && isLiveTarget(ownerTarget));
  const storageProvenance =
    ownership?.source === "page_author" ? "From the page’s author line" : ownership?.source === "none" && autoPickReason
      ? `Auto-picked (${autoPickReason})`
      : ownership?.source === "mockup_owner"
        ? "Synced from legacy .mockup-owner"
        : "Stored in Lens for this file";
  const provenanceNote = ownerLive
    ? `${storageProvenance} · each comment goes to its own recipients`
    : `The owner ${display} isn't a live agent, so it won't get these. Pick an owner, or send to whom they mention.`;
  const badgeText = ownerLive
    ? `${unsentCount} ${draftWord}`
    : `${unsentCount} ${draftWord} · owner not reachable`;
  const names = unsentTo?.map(name => "@" + name) ?? (ownerLive ? [display] : []);
  const audience = names.length < 2 ? names[0] : names.slice(0, -1).join(", ") + " and " + names.at(-1);
  const buttonText = sending
    ? `Sending ${unsentCount} ${plural}…`
    : `Send ${unsentCount} ${plural}${audience ? " to " + audience : ""}`;

  return (
    <div className="lens-file-batch-bar" data-state={ownerLive ? "draft" : "unassigned"}>
      <div className="lens-file-batch-meta">
        <span className="lens-file-batch-badge">{badgeText}</span>
        <Reason>{provenanceNote}</Reason>
      </div>
      <div className="lens-file-batch-actions">
        {!ownerLive ? renderPickOwnerControl() : null}
        <button
          type="button"
          className="lens-file-batch-btn"
          data-variant="primary"
          title={buttonText}
          disabled={sending || !canSend || unsentCount === 0}
          onClick={onSend}
        >
          {buttonText}
        </button>
      </div>
      {lastSend && !lastSend.humanLocal ? <FileSendOutcomes lastSend={lastSend} /> : null}
      {ownerError || sendError ? (
        <div className="lens-file-batch-error" role="alert">
          {ownerError ?? sendError}
        </div>
      ) : null}
    </div>
  );
}

/** Whole in its title: a narrow host cuts it short. */
const Reason = ({ children }: { children: string }) => (
  <span className="lens-file-batch-provenance" title={children}>{children}</span>
);

const at = (label: string) => `@${label.replace(/^@/, "").trim()}`;

/**
 * Per comment, Nexus's own answer: "Sent to @a @b", each "Not sent to @c: <Nexus's error>",
 * and who it did not go to ("@ghost isn't a live agent."). Data only: nothing to retry.
 */
export function FileSendOutcomes({ lastSend }: { lastSend: FileLastSend }) {
  return (
    <ul className="lens-file-batch-outcomes" aria-label="What was sent">
      {lastSend.results.map((result) => (
        <li key={result.entryId} className="lens-file-batch-outcome" data-entry={result.entryId}>
          <span className="lens-file-batch-outcome-alias">{result.threadAlias}</span>
          {result.sent.length ? (
            <span className="lens-file-batch-outcome-sent">{`Sent to ${result.sent.map(at).join(" ")}`}</span>
          ) : null}
          {result.pending?.length ? <span role="status">Delivery unconfirmed for {result.pending.map(at).join(" ")}</span> : null}
          {result.failed.map(({ label, error }) => (
            <span key={`failed-${label}`} className="lens-file-batch-error" role="alert">
              {`Not sent to ${at(label)}: ${error}`}
            </span>
          ))}
          {result.unreachable.map((reason) => (
            <span key={`unreachable-${reason}`} className="lens-file-batch-error" role="alert">
              {reason}
            </span>
          ))}
        </li>
      ))}
    </ul>
  );
}
