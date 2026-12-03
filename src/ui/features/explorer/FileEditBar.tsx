import { useEffect, useRef } from "react";
import { CircleAlert, Pencil, Undo2 } from "lucide-react";
import { Button } from "@/ui/design/primitives";

export type PendingLeavePrompt = {
  targetLabel: string;
  discardLabel: string;
  saveLabel: string;
};

export type FileEditValidationError = {
  title?: string;
  message: string;
};

export function FileEditBar({
  confirmingSave,
  confirmSubtitle = null,
  dirty,
  editCount,
  error,
  validationError = null,
  validating = false,
  fileName,
  savePending,
  onCancel,
  onCancelSave,
  onConfirmSave,
  onRequestSave,
  onUndo,
  canUndo = false,
  onRetryValidate,
  onChooseWorkspaceSave,
  pendingLeave = null,
  onKeepEditing,
  onDiscardAndLeave,
  onSaveAndLeave,
  busy = false,
  writer = null,
}: {
  confirmingSave: boolean;
  /** Optional subtitle shown while confirming save (e.g. validation summary). */
  confirmSubtitle?: string | null;
  dirty: boolean;
  /** Optional edit count for binary/structured editors (`Unsaved · K edit(s)`). */
  editCount?: number;
  error: string | null;
  /** Pre-save validation failure (e.g. officecli validate); switches bar into error state. */
  validationError?: FileEditValidationError | null;
  /** True while pre-save validation is running. */
  validating?: boolean;
  fileName: string;
  savePending: boolean;
  onCancel: () => void;
  onCancelSave: () => void;
  onConfirmSave: () => void;
  onRequestSave: () => void;
  /** Optional explicit Undo command connected to the active editor (v27 B-198). */
  onUndo?: () => void;
  canUndo?: boolean;
  onRetryValidate?: () => void;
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
  const hasValidationError = Boolean(validationError);
  const promptingLeave = Boolean(pendingLeave && !confirmingSave && !hasValidationError);
  const confirming = !hasValidationError && (confirmingSave || promptingLeave);

  useEffect(() => {
    if (confirming) keepEditingRef.current?.focus();
  }, [confirming]);

  const dirtySummary = dirty
    ? typeof editCount === "number" && editCount > 0
      ? `Unsaved · ${editCount} ${editCount === 1 ? "edit" : "edits"}`
      : "Unsaved changes"
    : "No changes";

  return (
    <div
      aria-busy={savePending || validating}
      aria-live="polite"
      className="file-edit-bar"
      data-confirming={confirming ? "true" : "false"}
      data-error={hasValidationError ? "true" : "false"}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || savePending || validating) return;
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
        {hasValidationError ? (
          <CircleAlert aria-hidden="true" size={13} />
        ) : (
          <Pencil aria-hidden="true" size={13} />
        )}
        <strong>
          {hasValidationError
            ? validationError?.title ?? "officecli validate failed"
            : confirmingSave
              ? `Save changes to ${fileName}?`
              : promptingLeave && pendingLeave
                ? `Unsaved changes in ${fileName}`
                : `Editing ${fileName}`}
        </strong>
        {hasValidationError && validationError ? (
          <span>{validationError.message}</span>
        ) : promptingLeave && pendingLeave ? (
          <span>Save or discard before {pendingLeave.targetLabel}?</span>
        ) : confirmingSave && confirmSubtitle ? (
          <span>{confirmSubtitle}</span>
        ) : !confirmingSave ? (
          <span>{dirtySummary}</span>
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
          hasValidationError
            ? `Validation failed for ${fileName}`
            : confirmingSave
              ? `Confirm edit to ${fileName}`
              : promptingLeave
                ? `Unsaved changes in ${fileName}`
                : undefined
        }
        className="file-edit-actions"
        role={confirming || hasValidationError ? "group" : undefined}
      >
        {hasValidationError ? (
          <>
            <Button
              disabled={savePending || validating}
              onClick={onCancel}
              size="xs"
              variant="ghost"
            >
              Discard
            </Button>
            <Button
              disabled={savePending || validating || busy || !onRetryValidate}
              onClick={onRetryValidate}
              size="xs"
              variant="primary"
            >
              {validating ? "Validating…" : "Retry validate"}
            </Button>
          </>
        ) : confirmingSave ? (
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
              disabled={savePending || validating}
              onClick={onKeepEditing}
              ref={keepEditingRef}
              size="xs"
              variant="ghost"
            >
              Keep editing
            </Button>
            <Button
              disabled={savePending || validating || busy}
              onClick={onDiscardAndLeave}
              size="xs"
              variant="ghost"
            >
              {pendingLeave.discardLabel}
            </Button>
            <Button
              disabled={savePending || validating || busy}
              onClick={onSaveAndLeave}
              size="xs"
              variant="primary"
            >
              {validating ? "Validating…" : savePending ? "Saving…" : pendingLeave.saveLabel}
            </Button>
          </>
        ) : (
          <>
            {onUndo ? (
              <Button
                disabled={!canUndo || savePending || validating}
                onClick={onUndo}
                size="xs"
                title="Undo last edit (Ctrl+Z)"
                variant="ghost"
              >
                <Undo2 aria-hidden="true" size={12} />
                Undo
              </Button>
            ) : null}
            <Button disabled={savePending || validating} onClick={onCancel} size="xs" variant="ghost">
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
            <Button
              disabled={!dirty || savePending || validating}
              onClick={onRequestSave}
              size="xs"
              variant="primary"
            >
              {validating ? "Validating…" : "Save changes"}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
