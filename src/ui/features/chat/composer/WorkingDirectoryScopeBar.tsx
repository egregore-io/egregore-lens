import { Folder, GitBranch, Hash, Layers } from "lucide-react";
import type { ChatContract } from "@/ui/workbench/contracts";
import { useSurfaceFramePlacement } from "@/ui/workbench/frame/surfaceHeader";

type WorkingDirectory = NonNullable<ChatContract["core"]["composer"]["workingDirectory"]>;
type ChannelFooter = NonNullable<ChatContract["core"]["composer"]["channelFooter"]>;

/**
 * v23 A-051..A-055: quiet scope footer beneath the composer showing project,
 * reported working folder, and branch (when reported). In compact rail chat,
 * project is omitted while folder/branch stay concise.
 */
export function WorkingDirectoryScopeBar({ directory }: { directory: WorkingDirectory }) {
  const placement = useSurfaceFramePlacement();
  const compactRail = placement === "rail";
  const path = directory.status === "reported" && directory.path?.trim()
    ? directory.path : null;
  const project = directory.project?.trim() || null;
  const branch = directory.branch?.trim() || null;
  const title = path ? `Reported working folder: ${path}` : "Working folder is not currently reported";
  return (
    <div className="lens-composer-scope-bar u-row" data-rail={compactRail ? "true" : undefined}>
      {!compactRail && project ? (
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

/** v23 A-171: quiet channel name and description footer under a channel composer. */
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

function abbreviatedFolder(path: string): string {
  if (/^[\\/]+$/.test(path) || /^[A-Za-z]:[\\/]+$/.test(path)) return path;
  const folder = path.replace(/[\\/]+$/, "").split(/[\\/]/).pop();
  return `../../${folder}`;
}
