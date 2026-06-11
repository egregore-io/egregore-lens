import { Loader2 } from "lucide-react";
import { Button } from "@/ui/design/primitives";

export function AgentProfileDeleteDialog({
  busy,
  name,
  onCancel,
  onConfirm,
  open,
}: {
  busy: boolean;
  name: string;
  onCancel: () => void;
  onConfirm: () => void;
  open: boolean;
}) {
  if (!open) return null;
  return (
    <div className="lens-modal-overlay lens-settings-modal-overlay">
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="agent-profile-delete-title"
        className="lens-modal-panel lens-settings-modal-panel"
      >
        <h2 id="agent-profile-delete-title" className="lens-settings-section-title">
          Delete Egregore profile "{name}"?
        </h2>
        <p className="lens-settings-dialog-body">
          This removes the saved profile JSON. Existing sessions are left alone.
        </p>
        <div className="lens-settings-dialog-actions">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={onCancel}
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={busy}
            onClick={onConfirm}
            className="lens-settings-delete-btn"
          >
            {busy ? <Loader2 className="lens-settings-spin-md" /> : null}
            Delete
          </Button>
        </div>
      </section>
    </div>
  );
}
