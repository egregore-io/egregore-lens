import { BookOpen, PenLine } from "lucide-react";
import { WAY_KEYS, type MarkdownWay } from "./useMarkdownWays";

/** One button between reading and writing. It says what a press does; plain text leads back to reading. */
export function WayButton({ way, next, locked, disabled, onChoose }: {
  way: MarkdownWay;
  /** Where the keys lead. */
  next: MarkdownWay;
  /** Why this file cannot be written in. */
  locked: string | null;
  disabled: boolean;
  onChoose: (way: MarkdownWay) => void;
}) {
  const to = way === "read" ? "write" : "read";
  const Icon = to === "write" ? PenLine : BookOpen;
  const why = to === "write" ? locked : null;
  return (
    <button type="button" className="files-bar-icon" disabled={disabled || why !== null}
      title={why ?? `${to === "write" ? "Write in this page" : "Read this page"}${next === to ? `, ${WAY_KEYS}` : ""}`}
      onClick={() => onChoose(to)}>
      <Icon aria-hidden="true" /><span>{to === "write" ? "Write" : "Read"}</span>
    </button>
  );
}
