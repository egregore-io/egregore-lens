import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
  IconButton,
} from "@/ui/design/primitives";
import {
  ChevronDown,
  Folder,
  FolderPlus,
  Loader2,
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
          className="size-5 min-h-5 min-w-5 shrink-0 rounded opacity-0 group-hover/project:opacity-100 focus:opacity-100 data-[state=open]:opacity-100"
        >
          <MoreHorizontal className="size-3.5" />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-40">
        {onOpenProject && (
          <DropdownMenuItem onSelect={onOpenProject}>
            <Folder className="mr-2 size-3.5" />
            Open project
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={onAddFolder}>
          <FolderPlus className="mr-2 size-3.5" />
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
    <div className="lens-rail-section flex items-center justify-between gap-2 px-3 pt-5 pb-1 text-muted-foreground">
      <Button
        variant="ghost"
        size="xs"
        onClick={onToggle}
        disabled={!onToggle}
        className="min-h-0 flex-1 justify-start gap-1 rounded-none px-0 text-left text-muted-foreground hover:bg-transparent hover:text-foreground disabled:cursor-default disabled:opacity-100"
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
      <span className="lens-rail-tiny inline-flex h-5 items-center rounded px-1.5 normal-case tracking-normal text-muted-foreground">
        0
      </span>
    );
  }

  return (
    <span className="lens-rail-tiny inline-flex h-5 items-center gap-1 rounded px-1.5 normal-case tracking-normal text-sky-300">
      <Loader2 className="size-3 animate-spin" />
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
          className="lens-rail-tiny h-5 min-h-5 gap-0.5 rounded px-1 normal-case tracking-normal text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <span>{VIEW_LABEL[view]}</span>
          <ChevronDown className="size-3" />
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
