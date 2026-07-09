import { ArrowRight } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import { Button, Input } from "@/ui/design/primitives";

export function AddressBar({
  ariaLabel,
  errorMessage,
  initialValue = "",
  leading,
  onSubmit,
  placeholder,
  submitLabel,
  validate,
}: {
  ariaLabel: string;
  errorMessage: string;
  initialValue?: string;
  leading?: ReactNode;
  onSubmit: (value: string) => void;
  placeholder: string;
  submitLabel: string;
  validate: (value: string) => boolean;
}) {
  const [draft, setDraft] = useState(initialValue);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setDraft(initialValue);
    setError(null);
  }, [initialValue]);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const nextValue = draft.trim();
    if (!validate(nextValue)) {
      setError(errorMessage);
      return;
    }
    setError(null);
    onSubmit(nextValue);
  };

  return (
    <form className="file-path-bar" onSubmit={submit}>
      {leading}
      <Input
        aria-label={ariaLabel}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        placeholder={placeholder}
      />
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
      {error ? <span className="file-path-error">{error}</span> : null}
    </form>
  );
}
