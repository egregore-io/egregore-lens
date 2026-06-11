import { ChevronRight, Eye, Minus } from "lucide-react";
import {
  Button,
  IconButton,
} from "@/ui/design/primitives";
import type { AuxiliaryItem } from "./types";

export function AuxiliaryBubbleRow({
  item,
  minimized,
  onInspectAuxiliary,
  onMinimizedChange,
}: {
  item: AuxiliaryItem;
  minimized: boolean;
  onInspectAuxiliary: (sessionId: string) => Promise<void>;
  onMinimizedChange: (minimized: boolean) => void;
}) {
  const inspectSessionId = auxiliaryInspectSessionId(item);
  const status =
    item.status === "error"
      ? "error"
      : item.status === "running"
        ? "running"
        : "idle";

  if (minimized) {
    return (
      <div className="lens-history-aux-minimized-row">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="lens-history-aux-chip"
          data-status={status}
          onClick={() => onMinimizedChange(false)}
          title={`Show ${item.name}`}
        >
          <Eye className="lens-history-icon u-shrink-0" />
          <span className="lens-history-aux-chip-name">{item.name}</span>
          <span className="lens-history-aux-chip-hint">watched</span>
          <ChevronRight className="lens-history-icon-sm u-shrink-0" />
        </Button>
      </div>
    );
  }

  return (
    <section className="lens-history-aux-card">
      <div className="u-row u-gap-3">
        <div className="lens-history-aux-avatar u-center u-shrink-0">
          <Eye className="lens-history-icon-md" />
        </div>
        <div className="u-min-w-0 u-flex-1">
          <div className="u-row u-wrap u-gap-2">
            <span className="lens-history-aux-name">{item.name}</span>
            <span className="lens-history-aux-status">
              {item.status}
            </span>
          </div>
          {item.detail ? (
            <div className="lens-history-aux-detail u-truncate">
              {item.detail}
            </div>
          ) : null}
        </div>
        <IconButton
          type="button"
          variant="ghost"
          size="icon-sm"
          className="lens-history-aux-minimize"
          onClick={() => onMinimizedChange(true)}
          title={`Minimize ${item.name}`}
        >
          <Minus className="lens-history-icon" />
        </IconButton>
        {inspectSessionId ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="lens-history-aux-inspect u-shrink-0"
            onClick={() => void onInspectAuxiliary(inspectSessionId)}
            title={`Inspect ${item.name} branch`}
          >
            Inspect
            <ChevronRight className="lens-history-icon-sm" />
          </Button>
        ) : null}
      </div>
      <div className="lens-history-aux-summary">{item.summary}</div>
      {item.reason ? (
        <div className="lens-history-aux-reason">
          {item.reason}
        </div>
      ) : null}
    </section>
  );
}

function auxiliaryInspectSessionId(item: AuxiliaryItem): string | null {
  const result = item.result ?? {};
  return (
    item.branchSessionId ??
    stringFromRecord(result, "auxiliary_session_id") ??
    stringFromRecord(result, "auxiliary_branch_id") ??
    stringFromRecord(result, "branch_session_id") ??
    null
  );
}

function stringFromRecord(
  record: Record<string, unknown>,
  key: string,
): string | null {
  const value = record[key];
  return typeof value === "string" && value.trim() ? value : null;
}
