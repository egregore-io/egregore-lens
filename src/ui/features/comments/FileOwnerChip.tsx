// One-click File Owner chip + popover picker (matching file-ownership-v1.html).
//
// Shows the file's synthetic comment-routing owner (agent, Operator, or Unassigned)
// in the file viewer header and lets the user change it with one click. Persists
// exclusively in Lens SQLite (plus read-only legacy .mockup-owner fallback) and
// never mutates any file on disk.
import { humanAgentName } from "@/lib/humanLabels";
import "./file-ownership.css";
import { Check, ChevronDown } from "lucide-react";
import { Identicon, Popover, PopoverContent, PopoverTrigger } from "@/ui/design/primitives";
import type { CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import type {
  CommentFileOwnershipView,
  CommentFileOwnerView,
} from "@/ports/comments/CommentsPort";
import { fileOwnerForTarget, formatOwnerDisplay, HUMAN_OWNER_DEFAULT, resolveOwnerTarget } from "./useFileOwnership";

export type FileOwnerMenuContentProps = {
  ownership: CommentFileOwnershipView | null;
  targets: readonly CommentDeliveryTarget[];
  pmLinkId: string | null;
  hasDrafts?: boolean;
  loading?: boolean;
  saving?: boolean;
  disabledReason?: string | null;
  allowHandleOnly?: boolean;
  autoPickReason?: string | null;
  error?: string | null;
  onChoose: (owner: CommentFileOwnerView | null) => void;
};

function ownerProvenanceHint(
  ownership: CommentFileOwnershipView | null,
  ownerMissing: boolean,
  display: string,
  autoPickReason: string | null,
): string {
  if (!ownership) return "Reading file owner…";
  if (ownerMissing) return ownership.projectId ? "Owner not found in this project" : "Owner not found on the connected roster";
  if (ownership.source === "none" && ownership.owner && autoPickReason) {
    return `Auto-picked (${autoPickReason})`;
  }
  if (ownership.source === "page_author") return `From the page's author line (${display})`;
  if (ownership.source === "mockup_owner") return `From legacy .mockup-owner (${display})`;
  if (ownership.source === "record") return `Stored in Lens (${display})`;
  return "No owner assigned";
}

export function FileOwnerMenuContent({
  ownership,
  targets,
  pmLinkId,
  allowHandleOnly = true,
  autoPickReason = null,
  error = null,
  onChoose,
}: FileOwnerMenuContentProps) {
  const owner = ownership?.owner ?? null;
  const resolvedTarget =
    owner?.kind === "agent"
      ? resolveOwnerTarget(owner, targets, { allowHandleOnly })
      : null;
  const ownerMissing = owner?.kind === "agent" && resolvedTarget === null;
  const choices = targets.filter((target) => !target.shadowedByRoster || target === resolvedTarget);
  const display = formatOwnerDisplay(owner);
  const provenanceHint = ownerProvenanceHint(ownership, ownerMissing, display, autoPickReason);
  const labelCounts = new Map<string, number>();
  for (const target of choices) {
    const clean = humanAgentName(target.label.replace(/^@/, ""), target.recipient.targetId).toLowerCase();
    labelCounts.set(clean, (labelCounts.get(clean) ?? 0) + 1);
  }

  return (
    <>
      <div className="lens-file-owner-popover-head">
        <strong>File owner</strong>
        <span className="lens-file-owner-popover-hint">{provenanceHint}</span>
      </div>

      <div className="lens-file-owner-section">Agents</div>
      <div className="lens-file-owner-list" role="menu" aria-label="File owner options">
        {choices.length === 0 ? (
          <div className="lens-file-owner-empty">{ownership?.projectId ? "No linked project agents available." : "No agents available."}</div>
        ) : (
          choices.map((target) => {
            const selected = resolvedTarget !== null && resolvedTarget.linkId === target.linkId;
            const isPm = pmLinkId === target.linkId;
            const cleanName = humanAgentName(target.label.replace(/^@/, ""), target.recipient.targetId);
            const duplicateLabel = (labelCounts.get(cleanName.toLowerCase()) ?? 0) > 1;
            const baseRole = isPm ? `Project PM · ${target.state}` : target.state;
            const roleNote = duplicateLabel ? `${baseRole} · another project` : baseRole;
            return (
              <button
                key={target.linkId}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                className="lens-file-owner-option"
                onClick={() =>
                  onChoose(fileOwnerForTarget(target))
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
          onClick={() => onChoose(owner?.kind === "human" ? owner : HUMAN_OWNER_DEFAULT)}
        >
          <span className="lens-file-owner-dot" data-state="human" aria-hidden="true" />
          <span className="lens-file-owner-option-name">{owner?.kind === "human" ? display : HUMAN_OWNER_DEFAULT.label}</span>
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
          onClick={() => onChoose(null)}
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
    </>
  );
}

export type FileOwnerChipProps = {
  /** Reader-only, declared page owner. Never supplies a recipient to the picker. */
  pageOwnerLabel?: string;
  ownership: CommentFileOwnershipView | null;
  targets: readonly CommentDeliveryTarget[];
  pmLinkId: string | null;
  /** Unsent comment drafts wait on this file: an unassigned chip turns amber (B-200). */
  hasDrafts?: boolean;
  allowHandleOnly?: boolean;
  autoPickReason?: string | null;
  loading?: boolean;
  saving?: boolean;
  disabledReason?: string | null;
  error?: string | null;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onSelectOwner: (owner: CommentFileOwnerView | null) => void;
};

export function FileOwnerChip({
  pageOwnerLabel,
  ownership,
  targets,
  pmLinkId,
  hasDrafts = false,
  allowHandleOnly = true,
  autoPickReason = null,
  loading = false,
  saving = false,
  disabledReason = null,
  error = null,
  open,
  onOpenChange,
  onSelectOwner,
}: FileOwnerChipProps) {
  const owner = ownership?.owner ?? null;
  const resolvedTarget =
    owner?.kind === "agent"
      ? resolveOwnerTarget(owner, targets, { allowHandleOnly })
      : null;
  const ownerMissing = owner?.kind === "agent" && resolvedTarget === null;
  // B-200: Neutral chip at rest (assigned or unassigned with no drafts);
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
  const declared = !loading && ownership?.source === "none" && !ownership.explicitlyCleared
    && !hasDrafts && !owner ? pageOwnerLabel : undefined;
  const identity = declared || (owner ? display : null);
  const blocked = Boolean(disabledReason) || saving;
  const provenanceHint = ownerProvenanceHint(ownership, ownerMissing, display, autoPickReason);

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
          aria-label={declared ? `Page owner: ${declared}. File owner unassigned` : `File owner: ${display}`}
          title={disabledReason ?? error ?? (declared ? `Page owner: ${declared} · Choose a file owner for comment delivery` : `File owner: ${display} · ${provenanceHint}`)}
        >
          {pageOwnerLabel !== undefined && identity
            ? <Identicon seed={identity} className="lens-file-owner-avatar" />
            : <span className="lens-file-owner-dot" data-state={tone} aria-hidden="true" />}
          {pageOwnerLabel === undefined && <span className="lens-file-owner-prefix">Owner:</span>}
          <strong className="lens-file-owner-label">{saving ? "Saving…" : declared || display}</strong>
          {pageOwnerLabel !== undefined && identity && <span className="lens-file-owner-prefix">· Owner</span>}
          <ChevronDown className="lens-file-owner-chevron" aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={6}
        className="lens-file-owner-popover"
        aria-label="Change file owner"
      >
        <FileOwnerMenuContent
          ownership={ownership}
          targets={targets}
          pmLinkId={pmLinkId}
          allowHandleOnly={allowHandleOnly}
          autoPickReason={autoPickReason}
          error={error}
          onChoose={choose}
        />
      </PopoverContent>
    </Popover>
  );
}
