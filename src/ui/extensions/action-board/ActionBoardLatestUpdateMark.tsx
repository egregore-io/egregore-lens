import "./ActionBoardUpdates.css";
import {
  Ban,
  Check,
  Eye,
  GitMerge,
  Info,
  Pause,
  Play,
  RefreshCw,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import type { ActionItemManualUpdateKind, ActionItemUpdateKind } from "@/runtime/types/projects";
import { formatUpdateSummary, type ActionItem } from "./actionBoardModel";
import { isNoteShownElsewhere } from "./ticketSeats";
import { useTicketOwnerDisplay } from "./ticketOwnerNames";

export interface UpdateKindSpec {
  kind: ActionItemUpdateKind;
  label: string;
  shortLabel: string;
  className: string;
  Icon: LucideIcon;
  auto?: boolean;
}

export const UPDATE_KIND_SPECS: Record<ActionItemUpdateKind, UpdateKindSpec> = {
  started: {
    kind: "started",
    label: "Started",
    shortLabel: "Started",
    className: "lens-upd-k-start",
    Icon: Play,
  },
  sent_to_review: {
    kind: "sent_to_review",
    label: "Sent to review",
    shortLabel: "Review",
    className: "lens-upd-k-review",
    Icon: Eye,
  },
  held: {
    kind: "held",
    label: "Held",
    shortLabel: "Held",
    className: "lens-upd-k-held",
    Icon: Pause,
  },
  passed: {
    kind: "passed",
    label: "Passed",
    shortLabel: "Passed",
    className: "lens-upd-k-pass",
    Icon: Check,
  },
  shipped: {
    kind: "shipped",
    label: "Merged or shipped",
    shortLabel: "Shipped",
    className: "lens-upd-k-ship",
    Icon: GitMerge,
  },
  blocked: {
    kind: "blocked",
    label: "Blocked",
    shortLabel: "Blocked",
    className: "lens-upd-k-block",
    Icon: Ban,
  },
  note: {
    kind: "note",
    label: "Note",
    shortLabel: "Note",
    className: "lens-upd-k-note",
    Icon: Info,
  },
  status_change: {
    kind: "status_change",
    label: "Status changed",
    shortLabel: "Status",
    className: "lens-upd-k-auto",
    Icon: RefreshCw,
    auto: true,
  },
  assignee_change: {
    kind: "assignee_change",
    label: "Assignee changed",
    shortLabel: "Assignee",
    className: "lens-upd-k-auto",
    Icon: RefreshCw,
    auto: true,
  },
};

export const MANUAL_UPDATE_KINDS: readonly ActionItemManualUpdateKind[] = [
  "started",
  "sent_to_review",
  "held",
  "passed",
  "shipped",
  "blocked",
  "note",
];

export function updateKindSpec(kind: ActionItemUpdateKind | string): UpdateKindSpec {
  return (UPDATE_KIND_SPECS as Record<string, UpdateKindSpec>)[kind] ?? UPDATE_KIND_SPECS.note;
}

export function ActionItemLatestUpdateMark({
  item,
}: {
  item: Pick<ActionItem, "latestUpdate"> & Partial<Pick<ActionItem, "egregoreProjectId">>;
}) {
  // (real-app D): an owner change names the owner, never the stored id.
  const ownerDisplay = useTicketOwnerDisplay();
  const latest = item.latestUpdate;
  if (!latest || isNoteShownElsewhere(latest)) return null;
  const spec = updateKindSpec(latest.kind);
  const age = formatRelativeTime(latest.createdAt);
  const body = formatUpdateSummary(latest.kind, latest.body.trim(), (id) => ownerDisplay(item.egregoreProjectId, id), item).text;
  const parts = [spec.label, body, age].filter(Boolean);
  const tooltip = parts.join(" · ");
  const Icon = spec.Icon;
  return (
    <span
      className={cn(
        "lens-upd-mark lens-upd-mark-mini",
        spec.className,
        spec.auto && "lens-upd-mark-sys",
      )}
      data-update-mark={latest.kind}
      role="img"
      aria-label={tooltip}
      title={tooltip}
    >
      <Icon aria-hidden="true" className="lens-upd-icon" />
    </span>
  );
}
