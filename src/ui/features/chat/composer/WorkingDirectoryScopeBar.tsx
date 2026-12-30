import type { ReactNode } from "react";
import { Folder, GitBranch, Hash, Layers } from "lucide-react";
import { partsOf, separatorOf, trimFolder } from "@/files/paths";
import type { ChatContract } from "@/ui/workbench/contracts";
import { useComposerHost } from "./composerHost";

type WorkingDirectory = NonNullable<ChatContract["core"]["composer"]["workingDirectory"]>;
type ChannelFooter = NonNullable<ChatContract["core"]["composer"]["channelFooter"]>;

/**
 * A-051..A-054: quiet scope footer beneath the composer showing project,
 * reported working folder, and branch (when reported). story 2:
 * every chat host shows all three, wherever it sits; a narrow host (fold level
 * 1, narrow design) moves the project and folder into the composer's More and
 * keeps the branch. When the session owns a project picker, `projectPicker`
 * takes the read-only project note's seat.
 */
export function WorkingDirectoryScopeBar({
  directory,
  projectPicker,
}: {
  directory: WorkingDirectory;
  /** The session's project picker; undefined keeps the read-only note. */
  projectPicker?: ReactNode;
}) {
  // story 2 (narrow design): at fold level 1 and below the project note and
  // the working folder fold with the picker into the composer's More (which
  // lists them); the branch stays. Only when a full composer with More is
  // mounted in this host, so nothing is ever dropped.
  const host = useComposerHost();
  const folded = Boolean(host && host.foldLevel >= 1 && host.overflowMounted);
  const path = directory.status === "reported" && directory.path?.trim()
    ? directory.path : null;
  const project = directory.project?.trim() || null;
  const branch = directory.branch?.trim() || null;
  const title = path ? `Reported working folder: ${path}` : "Working folder is not currently reported";
  if (folded && !branch) return null;
  return (
    <div className="lens-composer-scope-bar u-row">
      {projectPicker !== undefined ? projectPicker : project && !folded ? (
        <span
          className="lens-composer-scope-chip lens-composer-chip u-min-w-0"
          role="note"
          aria-label={`Project: ${project}`}
          title={`Project: ${project}`}
        >
          <Layers className="lens-composer-scope-icon" aria-hidden="true" />
          <span className="lens-composer-scope-label">{project}</span>
        </span>
      ) : null}
      {folded ? null : (
        <span
          className="lens-composer-scope-chip lens-composer-chip u-min-w-0"
          role="note"
          aria-label={title}
          title={title}
        >
          <Folder className="lens-composer-scope-icon" aria-hidden="true" />
          <span className="lens-composer-scope-label">
            {path ? abbreviatedFolder(path) : "Folder unavailable"}
          </span>
        </span>
      )}
      {branch ? (
        <span
          className="lens-composer-scope-chip lens-composer-chip u-min-w-0"
          role="note"
          aria-label={`Branch: ${branch}`}
          title={`Branch: ${branch}`}
        >
          <GitBranch className="lens-composer-scope-icon" aria-hidden="true" />
          <span className="lens-composer-scope-label">{branch}</span>
        </span>
      ) : null}
    </div>
  );
}

/** A-171: quiet channel name and description footer under a channel composer. */
export function ChannelScopeFooter({ channel }: { channel: ChannelFooter }) {
  const description = channel.description?.trim() || null;
  const name = channel.name.replace(/^#/, "");
  return (
    <div className="lens-composer-scope-bar lens-composer-channel-footer u-row" data-testid="composer-channel-footer">
      <span className="lens-composer-scope-chip lens-composer-chip u-min-w-0">
        <Hash className="lens-composer-scope-icon" aria-hidden="true" />
        <span className="lens-composer-scope-label">{name}</span>
      </span>
      {description ? (
        <span className="lens-composer-channel-desc u-truncate" title={description}>
          {description}
        </span>
      ) : null}
    </div>
  );
}

/** The end of a path is what tells folders apart: a short one is shown whole, of a long one the last two parts. */
export function abbreviatedFolder(path: string): string {
  const folder = trimFolder(path);
  const parts = partsOf(folder);
  return parts.length <= 3 ? folder : ["\u2026", ...parts.slice(-2)].join(separatorOf(folder));
}
