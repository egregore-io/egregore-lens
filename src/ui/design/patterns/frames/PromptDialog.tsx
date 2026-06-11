import { useEffect, useRef, useState } from "react";
import { Button, Input, Textarea } from "../../primitives";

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
    <div
      className="lens-modal-overlay fixed inset-0 z-[120] flex items-center justify-center px-6 py-8"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onCancel();
        }
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="lens-modal-panel w-full max-w-[420px] border bg-card p-4"
      >
        <h2 className="text-sm font-semibold">{title}</h2>
        {description ? (
          <p className="mt-2 text-sm leading-6 text-muted-foreground">
            {description}
          </p>
        ) : null}
        <label className="mt-4 block">
          {label ? (
            <span className="mb-1.5 block text-xs text-muted-foreground">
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
              className="w-full font-mono text-xs"
              onChange={(event) => setDraft(event.target.value)}
            />
          ) : (
            <Input
              ref={inputRef}
              value={draft}
              placeholder={placeholder}
              className="h-9 w-full text-sm"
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
          <p className="mt-2 text-xs text-destructive">{error}</p>
        ) : null}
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
            variant="primary"
            disabled={busy}
            onClick={submit}
          >
            {confirmLabel}
          </Button>
        </div>
      </section>
    </div>
  );
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel = "Confirm",
  destructive = false,
  busy = false,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  description?: string;
  confirmLabel?: string;
  destructive?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  if (!open) return null;
  return (
    <div
      className="lens-modal-overlay fixed inset-0 z-[120] flex items-center justify-center px-6 py-8"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onCancel();
        }
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="lens-modal-panel w-full max-w-[420px] border bg-card p-4"
      >
        <h2 className="text-sm font-semibold">{title}</h2>
        {description ? (
          <p className="mt-2 text-sm leading-6 text-muted-foreground">
            {description}
          </p>
        ) : null}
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
            variant={destructive ? "destructive" : "primary"}
            disabled={busy}
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </div>
      </section>
    </div>
  );
}
