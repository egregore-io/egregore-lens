import { Folder } from "lucide-react";
import type { ChatContract } from "@/ui/workbench/contracts";

type WorkingDirectory = NonNullable<ChatContract["core"]["composer"]["workingDirectory"]>;

/** A display-only counterpart to the native project's scope selector. */
export function WorkingDirectoryScopeBar({ directory }: { directory: WorkingDirectory }) {
  const path = directory.status === "reported" && directory.path?.trim()
    ? directory.path : null;
  const title = path ? `Reported working folder: ${path}` : "Working folder is not currently reported";
  return (
    <div className="lens-composer-scope-bar u-row">
      <span
        className="lens-composer-scope-chip lens-composer-chip u-min-w-0"
        role="note"
        aria-label={title}
        title={title}
      >
        <Folder className="lens-composer-scope-icon" aria-hidden />
        <span className="lens-composer-scope-label">
          {path ? abbreviatedFolder(path) : "Folder unavailable"}
        </span>
      </span>
    </div>
  );
}

function abbreviatedFolder(path: string): string {
  if (/^[\\/]+$/.test(path) || /^[A-Za-z]:[\\/]+$/.test(path)) return path;
  const folder = path.replace(/[\\/]+$/, "").split(/[\\/]/).pop();
  return `../../${folder}`;
}
