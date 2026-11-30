import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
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
      ariaLabel={title}
      overlayClassName="lens-prompt-dialog-overlay"
      panelClassName="lens-prompt-dialog-panel"
      footerClassName="lens-prompt-dialog-footer"
      overlayProps={{
        onMouseDown: onCancel,
        onKeyDown: (event) => {
          if (event.key === "Escape") {
            if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            event.stopPropagation();
            onCancel();
          }
        },
      }}
      panelProps={{
        onMouseDown: (event) => event.stopPropagation(),
      }}
      footer={
        <>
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
            variant="primary"
            disabled={busy}
            onClick={submit}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <h2 className="lens-prompt-dialog-title">{title}</h2>
      {description ? (
        <p className="lens-prompt-dialog-description">
          {description}
        </p>
      ) : null}
      <FormField
        className="lens-prompt-dialog-field"
        label={label}
        labelClassName="lens-prompt-dialog-label-text"
        error={error}
        errorClassName="lens-prompt-dialog-error"
      >
        {multiline ? (
          <Textarea
            ref={textareaRef}
            value={draft}
            placeholder={placeholder}
            rows={8}
            spellCheck={false}
            className="lens-prompt-dialog-textarea"
            onChange={(event) => setDraft(event.target.value)}
          />
        ) : (
          <Input
            ref={inputRef}
            value={draft}
            placeholder={placeholder}
            className="lens-prompt-dialog-input"
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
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
  overlayClassName = "lens-prompt-dialog-overlay",
  overlayStyle,
  panelClassName = "lens-prompt-dialog-panel",
  titleClassName = "lens-prompt-dialog-title",
  descriptionClassName = "lens-prompt-dialog-description",
  footerClassName = "lens-prompt-dialog-footer",
  confirmButtonClassName,
  errorClassName = "lens-prompt-dialog-error",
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
  overlayClassName?: string;
  overlayStyle?: CSSProperties;
  panelClassName?: string;
  titleClassName?: string;
  descriptionClassName?: string;
  footerClassName?: string;
  confirmButtonClassName?: string;
  errorClassName?: string;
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
      ariaLabel={title}
      overlayClassName={overlayClassName}
      panelClassName={panelClassName}
      footerClassName={footerClassName}
      overlayProps={{
        style: overlayStyle,
        onMouseDown: onCancel,
        onKeyDown: (event) => {
          if (event.key === "Escape") {
            if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            event.stopPropagation();
            onCancel();
          }
        },
      }}
      panelProps={{
        onMouseDown: (event) => event.stopPropagation(),
      }}
      footer={
        <>
          <Button
            ref={cancelRef}
            type="button"
            size="sm"
            variant="secondary"
            disabled={busy}
            autoFocus={destructive}
            onClick={onCancel}
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            variant={destructive ? "destructive" : "primary"}
            disabled={busy}
            className={confirmButtonClassName}
            onClick={onConfirm}
          >
            {confirmContent ?? confirmLabel}
          </Button>
        </>
      }
    >
      <h2 className={titleClassName}>{title}</h2>
      {description ? (
        <p className={descriptionClassName}>{description}</p>
      ) : null}
      {error ? (
        <p className={errorClassName} role="alert">
          {error}
        </p>
      ) : null}
    </ModalDialog>
  );
}
