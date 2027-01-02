import { CopySign } from "@/ui/design/motion/CopyWords";
import { ArrowRight, ExternalLink } from "lucide-react";
import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { surfaceUserActionError } from "@/stores/userActions";
import { Button, IconButton, Input } from "@/ui/design/primitives";

export function AddressBar({
  ariaKeyShortcuts,
  ariaLabel,
  autoFocus = false,
  copiedLabel,
  copyLabel,
  errorMessage,
  initialValue = "",
  leading,
  onOpenDefault,
  onSubmit,
  openDefaultLabel,
  placeholder,
  submitLabel,
  trailing,
  validate,
}: {
  ariaKeyShortcuts?: string;
  ariaLabel: string;
  autoFocus?: boolean;
  copiedLabel?: string;
  copyLabel?: string;
  errorMessage: string;
  initialValue?: string;
  leading?: ReactNode;
  onOpenDefault?: (value: string) => Promise<void> | void;
  onSubmit: (value: string) => void;
  openDefaultLabel?: string;
  placeholder: string;
  submitLabel: string;
  trailing?: ReactNode;
  validate: (value: string) => boolean;
}) {
  const [draft, setDraft] = useState(initialValue);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef<number | null>(null);
  const errorId = useId();

  useEffect(() => {
    setDraft(initialValue);
    setError(null);
    setCopied(false);
  }, [initialValue]);

  useEffect(
    () => () => {
      if (copiedTimerRef.current != null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    },
    [],
  );

  const validatedDraft = () => {
    const nextValue = draft.trim();
    if (!validate(nextValue)) {
      setError(errorMessage);
      return null;
    }
    setError(null);
    return nextValue;
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const nextValue = validatedDraft();
    if (!nextValue) return;
    onSubmit(nextValue);
  };

  const runPathAction = async (
    action: "copy" | "open-default",
    callback: (value: string) => Promise<void> | void,
  ): Promise<boolean> => {
    const nextValue = validatedDraft();
    if (!nextValue) return false;
    try {
      await callback(nextValue);
      return true;
    } catch (actionError) {
      surfaceUserActionError(actionError, {
        action,
        area: "files.address-bar",
        details: { path: nextValue },
        message:
          action === "copy"
            ? "Could not copy the file path."
            : "Could not open the file in its default application.",
        setError,
      });
      return false;
    }
  };

  const copyPath = async () => {
    const succeeded = await runPathAction("copy", async (value) => {
      if (!navigator.clipboard?.writeText) {
        throw new Error("Clipboard access is unavailable.");
      }
      await navigator.clipboard.writeText(value);
    });
    if (!succeeded) return;
    setCopied(true);
    if (copiedTimerRef.current != null) {
      window.clearTimeout(copiedTimerRef.current);
    }
    copiedTimerRef.current = window.setTimeout(() => {
      setCopied(false);
      copiedTimerRef.current = null;
    }, 1400);
  };

  return (
    <form className="file-path-bar" onSubmit={submit}>
      {leading}
      <Input
        aria-describedby={error ? errorId : undefined}
        aria-invalid={error ? true : undefined}
        aria-keyshortcuts={ariaKeyShortcuts}
        aria-label={ariaLabel}
        autoFocus={autoFocus}
        value={draft}
        onChange={(event) => {
          setDraft(event.target.value);
          if (error) setError(null);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Escape") {
            setDraft(initialValue);
            setError(null);
          }
        }}
        placeholder={placeholder}
      />
      {copyLabel ? (
        <IconButton
          aria-label={copied ? copiedLabel ?? "Address copied" : copyLabel}
          className="file-path-action"
          onClick={() => void copyPath()}
          title={copied ? copiedLabel ?? "Address copied" : copyLabel}
          type="button"
          variant="ghost"
        >
          <CopySign copied={copied} size={14} />
        </IconButton>
      ) : null}
      {onOpenDefault ? (
        <IconButton
          aria-label={openDefaultLabel ?? "Open in default application"}
          className="file-path-action"
          onClick={() => void runPathAction("open-default", onOpenDefault)}
          title={openDefaultLabel ?? "Open in default application"}
          type="button"
          variant="ghost"
        >
          <ExternalLink size={14} />
        </IconButton>
      ) : null}
      {trailing}
      <Button
        aria-label={submitLabel}
        className="file-path-submit"
        title={submitLabel}
        type="submit"
        variant="ghost"
      >
        <ArrowRight size={14} />
        <span>Open</span>
      </Button>
      {error ? (
        <span className="file-path-error" id={errorId} role="alert">
          {error}
        </span>
      ) : null}
    </form>
  );
}
