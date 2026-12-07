// Batch Send Bar for file comments (T-660, matching file-ownership-v1.html).
//
// Shows when a file has unsent draft comments or just finished a batch send:
// - Agent owner: "Send N comments to @owner" (one Nexus batch, per-thread replies)
// - Human owner (Owner): "Save N notes for Owner" (local only, zero agent ping)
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
import { formatOwnerDisplay } from "./useFileOwnership";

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
  freshCount?: number;
  retryCount?: number;
  otherOwnerCount?: number;
  retargetableOtherCount?: number;
  lastBatchSent: { count: number; ownerLabel: string; humanLocal: boolean } | null;
  batchSending: boolean;
  batchError: string | null;
  ownerError: string | null;
  canDeliver: boolean;
  onSendBatch: () => void;
  onRetargetAndSendBatch?: () => void;
  onClearStuck?: () => void;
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
  freshCount,
  retryCount = 0,
  otherOwnerCount = 0,
  retargetableOtherCount = 0,
  lastBatchSent,
  batchSending,
  batchError,
  ownerError,
  canDeliver,
  onSendBatch,
  onRetargetAndSendBatch,
  onClearStuck,
  onSaveLocalForHuman,
  onAssignPm,
  onOpenOwnerPicker,
  onSelectOwner,
}: FileOwnershipBarProps) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const showErrorOnly = unsentCount === 0 && !lastBatchSent && Boolean(ownerError || batchError);
  if (unsentCount === 0 && !lastBatchSent && !showErrorOnly) return null;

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
          {renderPickOwnerControl()}
        </div>
        {ownerError || batchError ? (
          <div className="lens-file-batch-error" role="alert">
            {ownerError ?? batchError}
          </div>
        ) : null}
      </div>
    );
  }

  // Human owner (Owner): local save only, never pings an agent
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
  const effectiveFresh = freshCount ?? unsentCount;
  const effectiveRetry = retryCount;
  const effectiveOther = otherOwnerCount;
  const isRetryOnly = effectiveFresh === 0 && effectiveRetry > 0;
  const isOtherOnly = effectiveFresh === 0 && effectiveRetry === 0 && effectiveOther > 0;
  const canRetargetStuck = isOtherOnly && retargetableOtherCount > 0 && Boolean(onRetargetAndSendBatch);
  const actionCount = isRetryOnly ? effectiveRetry : canRetargetStuck ? retargetableOtherCount : effectiveFresh;
  const actionPlural = actionCount === 1 ? "comment" : "comments";
  const freshDraftWord = effectiveFresh === 1 ? "draft" : "drafts";

  const storageProvenance =
    ownership?.source === "none" && autoPickReason
      ? `Auto-picked (${autoPickReason})`
      : ownership?.source === "mockup_owner"
        ? "Synced from legacy .mockup-owner"
        : "Stored in Lens for this file";
  const sendDisabled = batchSending || !canDeliver || !ownerTarget || (isOtherOnly && !canRetargetStuck);
  const unlinkedReason = !ownerTarget
    ? `Owner not found — ${display} is not linked to this project. Pick an owner to send.`
    : null;
  const provenanceNote =
    unlinkedReason ??
    (canRetargetStuck
      ? `Previous send to a retired or different agent failed — retarget to ${display} or clear`
      : isOtherOnly
        ? "Already started for another agent — retry from each comment's thread"
        : effectiveFresh > 0 && effectiveRetry > 0
          ? "Already-started comments stay on their own thread Retry"
          : storageProvenance);
  const badgeText = !ownerTarget
    ? `${unsentCount} ${draftWord} · owner not found`
    : canRetargetStuck
      ? `${retargetableOtherCount} stuck · ready to retarget`
      : isOtherOnly
        ? `${effectiveOther} started for another agent`
        : isRetryOnly
          ? `${effectiveRetry} to retry`
          : effectiveRetry > 0
            ? `${effectiveFresh} ${freshDraftWord} · ${effectiveRetry} to retry`
            : `${effectiveFresh} ${freshDraftWord}`;
  const buttonText = batchSending
    ? `${isRetryOnly ? "Retrying" : canRetargetStuck ? "Retargeting" : "Sending"} ${actionCount} ${actionPlural}…`
    : canRetargetStuck
      ? `Retarget & send ${retargetableOtherCount} ${actionPlural} to ${display}`
      : isOtherOnly
        ? "Retry from thread"
        : isRetryOnly
          ? `Retry ${effectiveRetry} ${actionPlural} to ${display}`
          : `Send ${effectiveFresh} ${actionPlural} to ${display}`;

  return (
    <div className="lens-file-batch-bar" data-state={ownerTarget ? "draft" : "unassigned"}>
      <div className="lens-file-batch-meta">
        <span className="lens-file-batch-badge">{badgeText}</span>
        <span className="lens-file-batch-provenance">{provenanceNote}</span>
      </div>
      <div className="lens-file-batch-actions">
        {!ownerTarget ? (
          renderPickOwnerControl()
        ) : (
          <>
            {canRetargetStuck && onClearStuck ? (
              <button
                type="button"
                className="lens-file-batch-btn"
                disabled={batchSending}
                onClick={onClearStuck}
              >
                Clear
              </button>
            ) : null}
            <button
              type="button"
              className="lens-file-batch-btn"
              data-variant="primary"
              disabled={sendDisabled}
              onClick={canRetargetStuck ? onRetargetAndSendBatch : onSendBatch}
            >
              {buttonText}
            </button>
          </>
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
