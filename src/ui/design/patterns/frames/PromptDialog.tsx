import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Button, Input, Textarea } from "../../primitives";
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
      <label className="lens-prompt-dialog-field">
        {label ? (
          <span className="lens-prompt-dialog-label-text">
            {label}
          </span>
        ) : null}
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
      </label>
      {error ? (
        <p className="lens-prompt-dialog-error">{error}</p>
      ) : null}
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
  overlayClassName = "lens-prompt-dialog-overlay",
  overlayStyle,
  panelClassName = "lens-prompt-dialog-panel",
  titleClassName = "lens-prompt-dialog-title",
  descriptionClassName = "lens-prompt-dialog-description",
  footerClassName = "lens-prompt-dialog-footer",
  confirmButtonClassName,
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
  overlayClassName?: string;
  overlayStyle?: CSSProperties;
  panelClassName?: string;
  titleClassName?: string;
  descriptionClassName?: string;
  footerClassName?: string;
  confirmButtonClassName?: string;
  confirmContent?: ReactNode;
  onConfirm: () => void;
  onCancel: () => void;
}) {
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
        <p className={descriptionClassName}>
          {description}
        </p>
      ) : null}
    </ModalDialog>
  );
}
