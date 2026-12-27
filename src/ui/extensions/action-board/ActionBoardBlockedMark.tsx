import "./ActionBoardAssociations.css";
import { Ban, Link2, Paperclip } from "lucide-react";
import type { ActionItem } from "./actionBoardModel";
import { said } from "@/lib/boardWord";

type BlockedSummary = Pick<ActionItem, "egregoreProjectId" | "blocked" | "blockedByRefs">;
type AssociationMetaSummary = Pick<ActionItem, "egregoreProjectId" | "blocked" | "blockedByRefs" | "documentCount" | "linkCount">;

function blockedRefsText(refs?: readonly string[]): string {
  const clean = (refs ?? []).filter(Boolean);
  if (clean.length === 0) return "";
  if (clean.length === 1) return clean[0]!;
  return `${clean[0]} +${clean.length - 1}`;
}

export function blockedTitle(refs?: readonly string[], projectId?: string | null): string {
  const clean = (refs ?? []).filter(Boolean);
  if (clean.length === 0) return said(projectId, "Blocked by an unfinished ticket");
  return `Blocked by ${clean.join(", ")}. Clears when done.`;
}

/**
 * Red Blocked chip for the open task card's meta line.
 * Derived from unfinished `blocked_by` links; renders nothing when not blocked.
 */
export function ActionItemBlockedChip({
  item,
}: {
  item: BlockedSummary;
}) {
  if (!item.blocked) return null;
  const refs = blockedRefsText(item.blockedByRefs);
  return (
    <span
      className="lens-assoc-blocked-chip"
      data-blocked-chip="true"
      title={blockedTitle(item.blockedByRefs, item.egregoreProjectId)}
    >
      <Ban aria-hidden="true" className="lens-assoc-blocked-chip-icon" />
      <span>Blocked</span>
      {refs ? <span className="lens-assoc-blocked-chip-refs">{refs}</span> : null}
    </span>
  );
}

/**
 * Red Blocked pill for the board card's top row (right-aligned beside the ref,
 * matching index-v2.html `.kblk`). Renders nothing when not blocked.
 */
export function ActionItemCardBlockedMark({
  item,
}: {
  item: BlockedSummary;
}) {
  if (!item.blocked) return null;
  const firstRef = (item.blockedByRefs ?? []).find(Boolean) ?? "";
  return (
    <span
      className="lens-assoc-card-blocked"
      data-assoc-blocked="true"
      role="img"
      aria-label={blockedTitle(item.blockedByRefs, item.egregoreProjectId)}
      title={blockedTitle(item.blockedByRefs, item.egregoreProjectId)}
    >
      <Ban aria-hidden="true" className="lens-assoc-mark-icon" />
      <span>{firstRef || "Blocked"}</span>
    </span>
  );
}

/**
 * Compact document count, link count, and (on rows) red Blocked indicator for
 * closed list rows and board cards. Renders nothing when all counts are 0 and
 * not blocked.
 */
export function ActionItemAssociationMeta({
  item,
  variant = "row",
}: {
  item: AssociationMetaSummary;
  variant?: "row" | "card";
}) {
  const docs = item.documentCount ?? 0;
  const links = item.linkCount ?? 0;
  const showRowBlocked = variant === "row" && Boolean(item.blocked);
  if (!showRowBlocked && docs <= 0 && links <= 0) return null;

  return (
    <>
      {docs > 0 ? (
        <span
          className="lens-assoc-mark"
          data-assoc-docs={String(docs)}
          role="img"
          aria-label={`${docs} linked ${docs === 1 ? "document" : "documents"}`}
          title={`${docs} linked ${docs === 1 ? "document" : "documents"}`}
        >
          <Paperclip aria-hidden="true" className="lens-assoc-mark-icon" />
          <span aria-hidden="true">{docs}</span>
        </span>
      ) : null}
      {links > 0 ? (
        <span
          className="lens-assoc-mark"
          data-assoc-links={String(links)}
          role="img"
          aria-label={`${links} related ${said(item.egregoreProjectId, links === 1 ? "ticket" : "tickets")}`}
          title={`${links} related ${said(item.egregoreProjectId, links === 1 ? "ticket" : "tickets")}`}
        >
          <Link2 aria-hidden="true" className="lens-assoc-mark-icon" />
          <span aria-hidden="true">{links}</span>
        </span>
      ) : null}
      {showRowBlocked ? (
        <span
          className="lens-assoc-row-blocked"
          data-assoc-blocked="true"
          role="img"
          aria-label={blockedTitle(item.blockedByRefs, item.egregoreProjectId)}
          title={blockedTitle(item.blockedByRefs, item.egregoreProjectId)}
        >
          <Ban aria-hidden="true" className="lens-assoc-mark-icon" />
        </span>
      ) : null}
    </>
  );
}
