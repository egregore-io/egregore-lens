import { useEffect, useRef } from "react";
import { CircleAlert, Pencil } from "lucide-react";
import { Button } from "@/ui/design/primitives";

export type PendingLeavePrompt = {
  targetLabel: string;
  discardLabel: string;
  saveLabel: string;
};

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
  pendingLeave = null,
  onKeepEditing,
  onDiscardAndLeave,
  onSaveAndLeave,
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
  /** Active unsaved-changes guard when leaving Edit or switching files while dirty. */
  pendingLeave?: PendingLeavePrompt | null;
  onKeepEditing?: () => void;
  onDiscardAndLeave?: () => void;
  onSaveAndLeave?: () => void;
  /** A writer choice is opening: no save may be confirmed until it settles. */
  busy?: boolean;
  /** The writer chosen when the edit began. */
  writer?: "session" | "workspace" | null;
}) {
  const keepEditingRef = useRef<HTMLButtonElement | null>(null);
  const promptingLeave = Boolean(pendingLeave && !confirmingSave);

  useEffect(() => {
    if (confirmingSave || promptingLeave) keepEditingRef.current?.focus();
  }, [confirmingSave, promptingLeave]);

  return (
    <div
      aria-busy={savePending}
      aria-live="polite"
      className="file-edit-bar"
      data-confirming={confirmingSave || promptingLeave ? "true" : "false"}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || savePending) return;
        if (confirmingSave) {
          event.preventDefault();
          onCancelSave();
        } else if (promptingLeave && onKeepEditing) {
          event.preventDefault();
          onKeepEditing();
        }
      }}
      role="status"
    >
      <div className="file-edit-label">
        <Pencil aria-hidden="true" size={13} />
        <strong>
          {confirmingSave
            ? `Save changes to ${fileName}?`
            : promptingLeave && pendingLeave
              ? `Unsaved changes in ${fileName}`
              : `Editing ${fileName}`}
        </strong>
        {promptingLeave && pendingLeave ? (
          <span>Save or discard before {pendingLeave.targetLabel}?</span>
        ) : !confirmingSave ? (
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
        aria-label={
          confirmingSave
            ? `Confirm edit to ${fileName}`
            : promptingLeave
              ? `Unsaved changes in ${fileName}`
              : undefined
        }
        className="file-edit-actions"
        role={confirmingSave || promptingLeave ? "group" : undefined}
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
        ) : promptingLeave && pendingLeave ? (
          <>
            <Button
              disabled={savePending}
              onClick={onKeepEditing}
              ref={keepEditingRef}
              size="xs"
              variant="ghost"
            >
              Keep editing
            </Button>
            <Button
              disabled={savePending || busy}
              onClick={onDiscardAndLeave}
              size="xs"
              variant="ghost"
            >
              {pendingLeave.discardLabel}
            </Button>
            <Button
              disabled={savePending || busy}
              onClick={onSaveAndLeave}
              size="xs"
              variant="primary"
            >
              {savePending ? "Saving…" : pendingLeave.saveLabel}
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
