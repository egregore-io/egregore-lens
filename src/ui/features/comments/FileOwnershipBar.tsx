// Batch Send Bar for file comments (T-660, matching file-ownership-v1.html).
//
// Shows when a file has unsent draft comments or just finished a batch send:
// - Agent owner: "Send N comments to @owner" (one Nexus batch, per-thread replies)
// - Human owner (Earl): "Save N notes for Earl" (local only, zero agent ping)
// - Unassigned: no-owner guard with optional "Assign PM @pm" + "Pick owner"
import "./file-ownership.css";
import type { CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import type { CommentFileOwnershipView } from "@/ports/comments/CommentsPort";
import { formatOwnerDisplay } from "./useFileOwnership";

export type FileOwnershipBarProps = {
  ownership: CommentFileOwnershipView | null;
  ownerTarget: CommentDeliveryTarget | null;
  pmTarget: CommentDeliveryTarget | null;
  unsentCount: number;
  lastBatchSent: { count: number; ownerLabel: string; humanLocal: boolean } | null;
  batchSending: boolean;
  batchError: string | null;
  ownerError: string | null;
  canDeliver: boolean;
  onSendBatch: () => void;
  onSaveLocalForHuman: () => void;
  onAssignPm: () => void;
  onOpenOwnerPicker: () => void;
};

export function FileOwnershipBar({
  ownership,
  ownerTarget,
  pmTarget,
  unsentCount,
  lastBatchSent,
  batchSending,
  batchError,
  ownerError,
  canDeliver,
  onSendBatch,
  onSaveLocalForHuman,
  onAssignPm,
  onOpenOwnerPicker,
}: FileOwnershipBarProps) {
  const showErrorOnly = unsentCount === 0 && !lastBatchSent && Boolean(ownerError || batchError);
  if (unsentCount === 0 && !lastBatchSent && !showErrorOnly) return null;

  const owner = ownership?.owner ?? null;
  const display = formatOwnerDisplay(owner);
  const plural = unsentCount === 1 ? "comment" : "comments";
  const draftWord = unsentCount === 1 ? "draft" : "drafts";
  const noteWord = unsentCount === 1 ? "note" : "notes";

  if (showErrorOnly) {
    return (
      <div className="lens-file-batch-bar" data-state="unassigned" role="alert">
        <span className="lens-file-batch-error">{ownerError ?? batchError}</span>
      </div>
    );
  }

  if (lastBatchSent && (unsentCount === 0 || lastBatchSent.humanLocal)) {
    const sentPlural = lastBatchSent.count === 1 ? "comment" : "comments";
    const sentNotePlural = lastBatchSent.count === 1 ? "note" : "notes";
    return (
      <div className="lens-file-batch-bar" data-state="sent" role="status">
        <div className="lens-file-batch-meta">
          <span className="lens-file-batch-badge">
            {lastBatchSent.humanLocal
              ? `Saved ${lastBatchSent.count} local ${sentNotePlural}`
              : `Sent ${lastBatchSent.count} ${sentPlural} to ${lastBatchSent.ownerLabel}`}
          </span>
          <span className="lens-file-batch-provenance">
            {lastBatchSent.humanLocal
              ? `Stored locally for ${lastBatchSent.ownerLabel} (no Nexus send)`
              : "Delivered via Nexus as 1 batch · replies land per thread"}
          </span>
        </div>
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
          <span className="lens-file-batch-provenance">
            {pmName
              ? `Comments never drop silently — pick an owner or fallback PM ${pmName}`
              : "Comments never drop silently — pick an owner before sending"}
          </span>
        </div>
        <div className="lens-file-batch-actions">
          {pmTarget && pmName ? (
            <button type="button" className="lens-file-batch-btn" onClick={onAssignPm}>
              Assign PM {pmName}
            </button>
          ) : null}
          <button
            type="button"
            className="lens-file-batch-btn"
            data-variant="warning"
            onClick={onOpenOwnerPicker}
          >
            Pick owner to send {unsentCount} {plural}
          </button>
        </div>
        {ownerError || batchError ? (
          <div className="lens-file-batch-error" role="alert">
            {ownerError ?? batchError}
          </div>
        ) : null}
      </div>
    );
  }

  // Human owner (Earl): local save only, never pings an agent
  if (owner.kind === "human") {
    return (
      <div className="lens-file-batch-bar" data-state="draft">
        <div className="lens-file-batch-meta">
          <span className="lens-file-batch-badge">
            {unsentCount} {draftWord}
          </span>
          <span className="lens-file-batch-provenance">
            Owner is <strong>{owner.label || "Earl"}</strong> (human) — saves locally, no agent ping
          </span>
        </div>
        <div className="lens-file-batch-actions">
          <button
            type="button"
            className="lens-file-batch-btn"
            data-variant="good"
            onClick={onSaveLocalForHuman}
          >
            Save {unsentCount} {noteWord} for {owner.label || "Earl"}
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

  // Agent owner
  const storageProvenance =
    ownership?.storageKind === "frontmatter"
      ? `Synced from owner: ${owner.id} in front matter`
      : ownership?.source === "mockup_owner"
        ? "Synced from .mockup-owner"
        : "Synced from Lens ownership record";
  const sendDisabled = batchSending || !canDeliver || !ownerTarget;
  const unlinkedReason = !ownerTarget
    ? `${display} is not linked to this project — pick a linked agent to send`
    : null;

  return (
    <div className="lens-file-batch-bar" data-state={ownerTarget ? "draft" : "unassigned"}>
      <div className="lens-file-batch-meta">
        <span className="lens-file-batch-badge">
          {unsentCount} {draftWord}
        </span>
        <span className="lens-file-batch-provenance">
          {unlinkedReason ?? storageProvenance}
        </span>
      </div>
      <div className="lens-file-batch-actions">
        {!ownerTarget ? (
          <button
            type="button"
            className="lens-file-batch-btn"
            data-variant="warning"
            onClick={onOpenOwnerPicker}
          >
            Pick owner to send {unsentCount} {plural}
          </button>
        ) : (
          <button
            type="button"
            className="lens-file-batch-btn"
            data-variant="primary"
            disabled={sendDisabled}
            onClick={onSendBatch}
          >
            {batchSending
              ? `Sending ${unsentCount} ${plural}…`
              : `Send ${unsentCount} ${plural} to ${display}`}
          </button>
        )}
      </div>
      {ownerError || batchError ? (
        <div className="lens-file-batch-error" role="alert">
          {ownerError ?? batchError}
        </div>
      ) : null}
    </div>
  );
}
