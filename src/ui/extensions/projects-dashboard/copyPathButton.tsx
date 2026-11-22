import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";
import { Button, Tooltip, TooltipProvider } from "@/ui/design/primitives";

/**
 * Copies a path the project page does not print (C44). Named for what it
 * copies; the full path is in its tooltip (hover and focus); "Copied" or
 * "Copy failed" for about 1.5 s, as the other copy controls in Lens
 * (navigator.clipboard, the same confirm and failure states). A
 * `describedBy` element can add an explanation for assistive technology.
 */
export function CopyPathButton({
  path,
  name,
  describedBy,
}: {
  path: string;
  /** What the path is, as in "Copy <name> path". */
  name: string;
  describedBy?: string;
}) {
  const [copied, setCopied] = useState<"copied" | "failed" | null>(null);
  useEffect(() => {
    if (!copied) return;
    const handle = window.setTimeout(() => setCopied(null), 1500);
    return () => window.clearTimeout(handle);
  }, [copied]);
  return (
    <TooltipProvider>
      <span className="lens-projects-copy-path">
        <Tooltip label={copied === "failed" ? "Copy failed" : copied === "copied" ? "Copied" : path}>
          <Button
            variant="ghost"
            size="icon-xs"
            className="lens-projects-copy-path-button"
            aria-label={`Copy ${name} path`}
            aria-describedby={describedBy}
            data-copied={copied ?? undefined}
            onClick={(event) => {
              event.stopPropagation();
              const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
              if (!clipboard?.writeText) {
                setCopied("failed");
                return;
              }
              clipboard.writeText(path).then(
                () => setCopied("copied"),
                () => setCopied("failed"),
              );
            }}
          >
            {copied === "copied" ? (
              <Check aria-hidden="true" className="lens-projects-button-icon" />
            ) : (
              <Copy aria-hidden="true" className="lens-projects-button-icon" />
            )}
          </Button>
        </Tooltip>
        <span
          className="lens-projects-copy-status"
          data-state={copied ?? undefined}
          role="status"
        >
          {copied === "copied" ? "Copied" : copied === "failed" ? "Copy failed" : ""}
        </span>
      </span>
    </TooltipProvider>
  );
}
