import { Loader2 } from "lucide-react";
import { ConfirmDialog } from "@/ui/design/patterns";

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
    <ConfirmDialog
      open
      title={`Delete Egregore profile "${name}"?`}
      description="This removes the saved profile JSON. Existing sessions are left alone."
      confirmLabel="Delete"
      destructive
      busy={busy}
      overlayClassName="lens-settings-modal-overlay"
      panelClassName="lens-settings-modal-panel"
      titleClassName="lens-settings-section-title"
      descriptionClassName="lens-settings-dialog-body"
      footerClassName="lens-settings-dialog-actions"
      confirmButtonClassName="lens-settings-delete-btn"
      confirmContent={
        <>
          {busy ? <Loader2 className="lens-settings-spin-md" /> : null}
          Delete
        </>
      }
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}
