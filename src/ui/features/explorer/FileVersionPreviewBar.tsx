import { ArrowLeft, Columns2, RotateCcw } from "lucide-react";
import { Button } from "@/ui/design/primitives";
import type { FileVersionPreview } from "@/stores/workbench/explorer";
import { formatVersionTimestamp } from "./FileVersionRail";

export function FileVersionPreviewBar({
  preview,
  compare,
  confirmingRestore,
  restorePending,
  onBack,
  onCompare,
  onBeginRestore,
  onCancelRestore,
  onConfirmRestore,
}: {
  preview: FileVersionPreview;
  compare: boolean;
  confirmingRestore: boolean;
  restorePending: boolean;
  onBack: () => void;
  onCompare: () => void;
  onBeginRestore: () => void;
  onCancelRestore: () => void;
  onConfirmRestore: () => void;
}) {
  return (
    <div className="file-version-preview-bar" role="status">
      <div className="file-version-preview-label">
        <span>Earlier version</span>
        <strong>{formatVersionTimestamp(preview.item.ended_at_ns)}</strong>
      </div>
      {confirmingRestore ? (
        <div className="file-version-restore-confirmation">
          <span>Restore only this file?</span>
          <Button disabled={restorePending} onClick={onCancelRestore} size="xs" type="button" variant="ghost">
            Cancel
          </Button>
          <Button disabled={restorePending} onClick={onConfirmRestore} size="xs" type="button" variant="primary">
            {restorePending ? "Restoring…" : "Restore file"}
          </Button>
        </div>
      ) : (
        <div className="file-version-preview-actions">
          <Button
            aria-label="Back to current"
            onClick={onBack}
            size="xs"
            title="Back to current"
            type="button"
            variant="ghost"
          >
            <ArrowLeft size={13} />
            <span className="file-version-action-label">Back to current</span>
          </Button>
          {!preview.result.binary ? (
            <Button
              aria-pressed={compare}
              aria-label="Compare"
              onClick={onCompare}
              size="xs"
              title="Compare"
              type="button"
              variant={compare ? "secondary" : "ghost"}
            >
              <Columns2 size={13} />
              <span className="file-version-action-label">Compare</span>
            </Button>
          ) : null}
          <Button
            aria-label="Restore this version"
            onClick={onBeginRestore}
            size="xs"
            title="Restore this version"
            type="button"
            variant="secondary"
          >
            <RotateCcw size={13} />
            <span className="file-version-action-label">Restore this version</span>
          </Button>
        </div>
      )}
    </div>
  );
}
