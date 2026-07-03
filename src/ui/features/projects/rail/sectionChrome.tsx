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
  right,
  onToggle,
}: {
  label: string;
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
        <span>{label}</span>
      </Button>
      {right}
    </div>
  );
}

export function RunningCount({ count }: { count: number }) {
  if (count === 0) {
    return (
      <span className="lens-rail-tiny lens-rail-count lens-rail-plain lens-rail-muted">
        0
      </span>
    );
  }

  return (
    <span className="lens-rail-tiny lens-rail-count lens-rail-plain lens-rail-running">
      <Spinner size="sm" className="lens-rail-icon-xs lens-projects-spin" />
      {count}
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
