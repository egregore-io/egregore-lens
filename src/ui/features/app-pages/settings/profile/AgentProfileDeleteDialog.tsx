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
    <div className="lens-modal-overlay fixed inset-0 z-[120] flex items-center justify-center px-6 py-8">
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="agent-profile-delete-title"
        className="lens-modal-panel w-full max-w-[420px] border bg-card p-4"
      >
        <h2 id="agent-profile-delete-title" className="text-sm font-semibold">
          Delete Egregore profile "{name}"?
        </h2>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">
          This removes the saved profile JSON. Existing sessions are left alone.
        </p>
        <div className="mt-5 flex justify-end gap-2">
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
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
          >
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : null}
            Delete
          </Button>
        </div>
      </section>
    </div>
  );
}
