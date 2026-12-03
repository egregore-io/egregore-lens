import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
  IconButton,
  Spinner,
} from "@/ui/design/primitives";
import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderPlus,
  MoreHorizontal,
} from "lucide-react";
import { type SessionView, VIEW_LABEL } from "../projectRailData";

export function ProjectOverflowMenu({
  onAddFolder,
  onOpenProject,
}: {
  onAddFolder: () => void;
  onOpenProject?: () => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton
          variant="ghost"
          size="icon-xs"
          title="Project actions"
          aria-label="Project actions"
          className="lens-rail-project-action u-shrink-0"
        >
          <MoreHorizontal className="lens-rail-icon-sm" />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="lens-rail-project-menu">
        {onOpenProject && (
          <DropdownMenuItem onSelect={onOpenProject}>
            <Folder className="lens-rail-menu-icon" />
            Open project
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={onAddFolder}>
          <FolderPlus className="lens-rail-menu-icon" />
          Add folder
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function SectionHeader({
  label,
  count,
  right,
  open,
  onToggle,
}: {
  label: string;
  count?: React.ReactNode;
  right?: React.ReactNode;
  open?: boolean;
  onToggle?: () => void;
}) {
  return (
    <div className="lens-rail-section lens-rail-section-header lens-rail-muted">
      <Button
        variant="ghost"
        size="xs"
        onClick={onToggle}
        disabled={!onToggle}
        className="lens-rail-section-toggle lens-rail-muted u-flex-1"
      >
        {onToggle ? (
          <ChevronRight
            className={`lens-rail-section-chev${open ? " is-open" : ""}`}
            aria-hidden="true"
          />
        ) : null}
        <span>{label}</span>
        {count !== undefined && count !== null ? (
          <span className="lens-rail-section-count">{count}</span>
        ) : null}
      </Button>
      {right}
    </div>
  );
}

/**
 * Rail redesign 2a: Running sessions renders as a GLASS STAT CARD — accent
 * gradient wash, big count, provider subline, activity bars — instead of a
 * plain section header. Accent-driven throughout, so Void/Prism/Nocturne
 * each tint it their own way. Clicking toggles the running-rows list.
 */
export function RunningGlassCard({
  count,
  sub,
  open,
  onToggle,
}: {
  count: number;
  sub: string;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      className="lens-rail-glass-card"
      aria-expanded={open}
      data-live={count > 0 ? "true" : "false"}
      onClick={onToggle}
    >
      <span aria-hidden="true" className="lens-rail-glass-sheen" />
      <span className="lens-rail-glass-main">
        <span className="lens-rail-glass-label">Running sessions</span>
        <span className="lens-rail-glass-count">{count}</span>
        <span className="lens-rail-glass-sub">{sub}</span>
      </span>
    </button>
  );
}

/**
 * `count` running (the spinner shows while any run); `total`, when given, is
 * the number shown: everything the section lists, running or not.
 */
export function RunningCount({ count, total = count }: { count: number; total?: number }) {
  if (count === 0) {
    return (
      <span className="lens-rail-tiny lens-rail-count lens-rail-plain lens-rail-muted">
        {total}
      </span>
    );
  }

  return (
    <span className="lens-rail-tiny lens-rail-count lens-rail-plain lens-rail-running">
      <Spinner size="sm" className="lens-rail-icon-xs lens-projects-spin" />
      {total}
    </span>
  );
}

export function SessionViewToggle({
  view,
  onChange,
}: {
  view: SessionView;
  onChange: (v: SessionView) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="xs"
          title="Sort sessions"
          className="lens-rail-tiny lens-rail-view-toggle lens-rail-plain lens-rail-muted"
        >
          <span>{VIEW_LABEL[view]}</span>
          <ChevronDown className="lens-rail-icon-xs" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuRadioGroup
          value={view}
          onValueChange={(v) => onChange(v as SessionView)}
        >
          <DropdownMenuRadioItem value="recent">
            Recent (date)
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="by-profile">
            Group by profile
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
