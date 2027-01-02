import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button, Input, Textarea } from "../../primitives";
import { FormField } from "../forms";
import { ModalDialog } from "./ModalDialog";

// Design-system replacement for window.prompt: one focused value, Enter to
// confirm, Escape to cancel. `multiline` switches to a textarea for paste
// flows (theme/profile JSON import).
export function PromptDialog({
  open,
  title,
  description,
  label,
  initialValue = "",
  placeholder,
  confirmLabel = "Save",
  multiline = false,
  error,
  busy = false,
  onSubmit,
  onCancel,
}: {
  open: boolean;
  title: string;
  description?: string;
  label?: string;
  initialValue?: string;
  placeholder?: string;
  confirmLabel?: string;
  multiline?: boolean;
  error?: string | null;
  busy?: boolean;
  onSubmit: (value: string) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(initialValue);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setDraft(initialValue);
    const handle = window.requestAnimationFrame(() => {
      const el = multiline ? textareaRef.current : inputRef.current;
      el?.focus();
      if (el instanceof HTMLInputElement) el.select();
    });
    return () => window.cancelAnimationFrame(handle);
  }, [open, initialValue, multiline]);

  if (!open) return null;

  const submit = () => {
    if (busy) return;
    onSubmit(draft);
  };

  return (
    <ModalDialog
      title={title}
      note={description}
      onClose={onCancel}
      closeDisabled={busy}
      closeOnEscape={!busy}
      closeOnOverlayMouseDown={!busy}
      footer={
        <>
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            onClick={onCancel}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={busy}
            onClick={submit}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <FormField
        className="lens-dialog-field"
        label={label}
        error={error}
        errorClassName="lens-dialog-error"
      >
        {multiline ? (
          <Textarea
            ref={textareaRef}
            value={draft}
            placeholder={placeholder}
            disabled={busy}
            rows={8}
            spellCheck={false}
            onChange={(event) => setDraft(event.target.value)}
          />
        ) : (
          <Input
            ref={inputRef}
            value={draft}
            placeholder={placeholder}
            disabled={busy}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                event.preventDefault();
                submit();
              }
            }}
          />
        )}
      </FormField>
    </ModalDialog>
  );
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel = "Confirm",
  destructive = false,
  busy = false,
  error,
  confirmContent,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  description?: string;
  confirmLabel?: string;
  destructive?: boolean;
  busy?: boolean;
  error?: string | null;
  confirmContent?: ReactNode;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!open || !destructive) return;
    // Radix context menus restore focus to their trigger after selection.
    // Settle after that restoration so a destructive confirmation always
    // leaves the safe action focused rather than the obscured rail row.
    const handle = window.setTimeout(() => cancelRef.current?.focus(), 50);
    return () => window.clearTimeout(handle);
  }, [destructive, open]);
  if (!open) return null;
  return (
    <ModalDialog
      title={title}
      note={description}
      onClose={onCancel}
      closeDisabled={busy}
      closeOnEscape={!busy}
      closeOnOverlayMouseDown={!busy}
      footer={
        <>
          <Button
            ref={cancelRef}
            type="button"
            variant="secondary"
            disabled={busy}
            autoFocus={destructive}
            onClick={onCancel}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant={destructive ? "destructive" : "primary"}
            disabled={busy}
            onClick={onConfirm}
          >
            {confirmContent ?? confirmLabel}
          </Button>
        </>
      }
    >
      {error ? (
        <p className="lens-dialog-error" role="alert">
          {error}
        </p>
      ) : null}
    </ModalDialog>
  );
}
