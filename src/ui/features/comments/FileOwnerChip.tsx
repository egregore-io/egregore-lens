// One-click File Owner chip + popover picker (T-660, matching file-ownership-v1.html).
//
// Shows the file's synthetic comment-routing owner (agent, Earl, or Unassigned)
// in the file viewer header and lets the user change it with one click. Persists
// exclusively in Lens SQLite (plus read-only legacy .mockup-owner fallback) and
// never mutates any file on disk.
import "./file-ownership.css";
import { Check, ChevronDown } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/design/primitives";
import type { CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import type {
  CommentFileOwnershipView,
  CommentFileOwnerView,
} from "@/ports/comments/CommentsPort";
import { formatOwnerDisplay, HUMAN_OWNER_EARL, resolveOwnerTarget } from "./useFileOwnership";
import { sameRecipient } from "./useCommentThreads";

export type FileOwnerChipProps = {
  ownership: CommentFileOwnershipView | null;
  targets: readonly CommentDeliveryTarget[];
  pmLinkId: string | null;
  hasDrafts?: boolean;
  loading?: boolean;
  saving?: boolean;
  disabledReason?: string | null;
  error?: string | null;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onSelectOwner: (owner: CommentFileOwnerView | null) => void;
};

function targetIsSelected(
  owner: CommentFileOwnerView | null,
  target: CommentDeliveryTarget,
): boolean {
  if (!owner || owner.kind !== "agent") return false;
  // Exact persisted recipient: never highlight a namesake with a different identity.
  if (owner.recipient) {
    return sameRecipient(owner.recipient, target.recipient);
  }
  const ownerHandle = owner.id.replace(/^@/, "").trim().toLowerCase();
  return (
    target.recipient.targetId.toLowerCase() === ownerHandle ||
    target.label.replace(/^@/, "").trim().toLowerCase() === ownerHandle
  );
}

export function FileOwnerChip({
  ownership,
  targets,
  pmLinkId,
  hasDrafts = false,
  loading = false,
  saving = false,
  disabledReason = null,
  error = null,
  open,
  onOpenChange,
  onSelectOwner,
}: FileOwnerChipProps) {
  const owner = ownership?.owner ?? null;
  const resolvedTarget = owner?.kind === "agent" ? resolveOwnerTarget(owner, targets) : null;
  const ownerMissing = owner?.kind === "agent" && resolvedTarget === null;
  // v23 B-200: Neutral chip at rest (assigned or unassigned with no drafts);
  // amber warning only when unassigned/missing AND drafts are waiting.
  const tone =
    !owner || ownerMissing
      ? hasDrafts
        ? "warning"
        : "neutral"
      : owner.kind === "human"
        ? "human"
        : "agent";
  const display = loading && !ownership ? "…" : formatOwnerDisplay(owner);
  const blocked = Boolean(disabledReason) || saving;

  const provenanceHint = !ownership
    ? "Reading file owner…"
    : ownerMissing
      ? "Owner not found in this project"
      : ownership.source === "mockup_owner"
        ? `From legacy .mockup-owner (${display})`
        : ownership.source === "record"
          ? `Stored in Lens (${display})`
          : "No owner assigned";

  const choose = (next: CommentFileOwnerView | null) => {
    onOpenChange?.(false);
    onSelectOwner(next);
  };

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="lens-file-owner-chip"
          data-tone={tone}
          disabled={blocked}
          aria-label={`File owner: ${display}`}
          title={disabledReason ?? error ?? `File owner: ${display} · ${provenanceHint}`}
        >
          <span
            className="lens-file-owner-dot"
            data-state={tone}
            aria-hidden="true"
          />
          <span className="lens-file-owner-prefix">Owner:</span>
          <strong className="lens-file-owner-label">{saving ? "Saving…" : display}</strong>
          <ChevronDown className="lens-file-owner-chevron" aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={6}
        className="lens-file-owner-popover"
        aria-label="Change file owner"
      >
        <div className="lens-file-owner-popover-head">
          <strong>File owner</strong>
          <span className="lens-file-owner-popover-hint">{provenanceHint}</span>
        </div>

        <div className="lens-file-owner-section">Agents</div>
        <div className="lens-file-owner-list" role="menu" aria-label="File owner options">
          {targets.length === 0 ? (
            <div className="lens-file-owner-empty">No linked project agents available.</div>
          ) : (
            targets.map((target) => {
              const selected = targetIsSelected(owner, target);
              const isPm = pmLinkId === target.linkId;
              const cleanName = target.label.replace(/^@/, "").trim() || target.recipient.targetId;
              const roleNote = isPm
                ? `Project PM · ${target.state}`
                : target.state;
              return (
                <button
                  key={target.linkId}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  className="lens-file-owner-option"
                  onClick={() =>
                    choose({
                      kind: "agent",
                      id: cleanName,
                      label: cleanName,
                      recipient: target.recipient,
                    })
                  }
                >
                  <span className="lens-file-owner-dot" data-state="agent" aria-hidden="true" />
                  <span className="lens-file-owner-option-name">@{cleanName}</span>
                  <span className="lens-file-owner-option-role">{roleNote}</span>
                  {selected ? (
                    <Check className="lens-file-owner-check" aria-hidden="true" />
                  ) : null}
                </button>
              );
            })
          )}

          <div className="lens-file-owner-section">Person / Guard</div>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={owner?.kind === "human"}
            className="lens-file-owner-option"
            onClick={() => choose(HUMAN_OWNER_EARL)}
          >
            <span className="lens-file-owner-dot" data-state="human" aria-hidden="true" />
            <span className="lens-file-owner-option-name">Earl</span>
            <span className="lens-file-owner-option-role">Human · local owner</span>
            {owner?.kind === "human" ? (
              <Check className="lens-file-owner-check" aria-hidden="true" />
            ) : null}
          </button>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={owner === null}
            className="lens-file-owner-option"
            onClick={() => choose(null)}
          >
            <span className="lens-file-owner-dot" data-state="warning" aria-hidden="true" />
            <span className="lens-file-owner-option-name">Unassigned</span>
            <span className="lens-file-owner-option-role">Clear owner</span>
            {owner === null ? (
              <Check className="lens-file-owner-check" aria-hidden="true" />
            ) : null}
          </button>
        </div>

        {error ? (
          <div className="lens-file-owner-error" role="alert">
            {error}
          </div>
        ) : null}

        <div className="lens-file-owner-popover-foot">
          <div>
            Stored in Lens for this file (never edits the file on disk).
          </div>
          <div>
            Current record:{" "}
            <code>
              {!owner ? "unassigned" : ownerMissing ? `${display} (owner not found)` : display}
            </code>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
