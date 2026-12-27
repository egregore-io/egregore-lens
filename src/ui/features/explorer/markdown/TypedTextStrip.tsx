import { Lock } from "lucide-react";
import { Button } from "@/ui/design/primitives";

/** What was typed in a file that could not be opened for writing. */
export function TypedTextStrip({ reason, text, onDiscard, onRetry }: {
  reason: string | null;
  text: string;
  onDiscard: () => void;
  onRetry: () => void;
}) {
  return (
    <div className="file-readonly-banner" role="alert">
      <div className="file-readonly-banner-label">
        <Lock aria-hidden="true" size={13} />
        <span>{reason ?? "The file is not open for writing."} What you typed is kept here, not saved.</span>
      </div>
      <div className="file-edit-actions">
        <Button onClick={onDiscard} size="xs" variant="ghost">Discard</Button>
        <Button onClick={() => void navigator.clipboard?.writeText(text)} size="xs" variant="ghost">Copy text</Button>
        <Button onClick={onRetry} size="xs" variant="primary">Try again</Button>
      </div>
    </div>
  );
}
