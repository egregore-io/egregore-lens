import { useEffect, useRef } from "react";
import { CircleAlert, Pencil } from "lucide-react";
import { Button } from "@/ui/design/primitives";

export function FileEditBar({
  confirmingSave,
  dirty,
  error,
  fileName,
  savePending,
  onCancel,
  onCancelSave,
  onConfirmSave,
  onRequestSave,
  onChooseWorkspaceSave,
  busy = false,
  writer = null,
}: {
  confirmingSave: boolean;
  dirty: boolean;
  error: string | null;
  fileName: string;
  savePending: boolean;
  onCancel: () => void;
  onCancelSave: () => void;
  onConfirmSave: () => void;
  onRequestSave: () => void;
  /** Offered only after a session save failed: an explicit move to the disk writer. */
  onChooseWorkspaceSave?: () => void;
  /** A writer choice is opening: no save may be confirmed until it settles. */
  busy?: boolean;
  /** The writer chosen when the edit began. */
  writer?: "session" | "workspace" | null;
}) {
  const keepEditingRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (confirmingSave) keepEditingRef.current?.focus();
  }, [confirmingSave]);

  return (
    <div
      aria-busy={savePending}
      aria-live="polite"
      className="file-edit-bar"
      data-confirming={confirmingSave ? "true" : "false"}
      onKeyDown={(event) => {
        if (confirmingSave && event.key === "Escape" && !savePending) {
          event.preventDefault();
          onCancelSave();
        }
      }}
      role="status"
    >
      <div className="file-edit-label">
        <Pencil aria-hidden="true" size={13} />
        <strong>
          {confirmingSave ? `Save changes to ${fileName}?` : `Editing ${fileName}`}
        </strong>
        {!confirmingSave ? (
          <span>{dirty ? "Unsaved changes" : "No changes"}</span>
        ) : null}
        {writer ? (
          <span
            data-file-edit-writer={writer}
            title={
              writer === "session"
                ? "Saves through this chat's file manager"
                : "Saves straight to the file on disk; not a version or context sync"
            }
          >
            {writer === "session" ? "Through chat" : "On disk"}
          </span>
        ) : null}
      </div>
      {error ? (
        <div className="file-edit-error" role="alert">
          <CircleAlert aria-hidden="true" size={13} />
          <span>{error}</span>
        </div>
      ) : null}
      <div
        aria-label={confirmingSave ? `Confirm edit to ${fileName}` : undefined}
        className="file-edit-actions"
        role={confirmingSave ? "group" : undefined}
      >
        {confirmingSave ? (
          <>
            <Button
              disabled={savePending}
              onClick={onCancelSave}
              ref={keepEditingRef}
              size="xs"
              variant="ghost"
            >
              Keep editing
            </Button>
            <Button disabled={savePending || busy} onClick={onConfirmSave} size="xs" variant="primary">
              {savePending ? "Saving…" : "Save file"}
            </Button>
          </>
        ) : (
          <>
            <Button disabled={savePending} onClick={onCancel} size="xs" variant="ghost">
              Discard edits
            </Button>
            {onChooseWorkspaceSave ? (
              <Button
                disabled={savePending || busy}
                onClick={onChooseWorkspaceSave}
                size="xs"
                title={`Save this text straight to ${fileName} on disk, after a new confirmation`}
                variant="ghost"
              >
                Save on disk instead
              </Button>
            ) : null}
            <Button disabled={!dirty || savePending} onClick={onRequestSave} size="xs" variant="primary">
              Save changes
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
