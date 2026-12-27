import { ConfirmDialog } from "@/ui/design/patterns";
import { Spinner } from "@/ui/design/primitives";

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
      confirmContent={
        <>
          {busy ? <Spinner size="sm" className="lens-settings-spin-md" /> : null}
          Delete
        </>
      }
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}
