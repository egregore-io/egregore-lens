import { egregoreChatEnabled } from "@/lib/buildFeatures";
import type { ReactNode } from "react";
import {
  ClipboardList,
  FilePenLine,
  FolderKanban,
  MessageSquare,
  Network,
  PanelLeftOpen,
  Plus,
  Puzzle,
  Settings,
} from "lucide-react";
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
  IconButton,
} from "@/ui/design/primitives";
import type { RailDomain, RailShellState } from "@/stores/workbench/railShell";
import type { ProjectRailSurfaceEntry } from "./projectRailSlots";
import { FILES_IN_CENTER_TITLE } from "@/ui/features/files/filesSurface";

// v27 collapsed 48px icon spine (B-008): rendered ONLY when `shell.mode === "spine"`.
// Exact canonical order:
//   Projects · Chat · [Editor, when pinned] · Nexus · Action Board · New agent session (+) · Plugins
//   [any extra user-pinned extensions] · grow · divider · Settings · Expand sidebar.
// Badge-free by default; hover peeks show the domain panel in a flyout.

export function RailSpine({
  shell,
  pinned,
  activeDestination,
  ready,
  projects,
  nexus,
  actionBoard,
  editor,
  renderPeek,
  onOpenChat,
  onNewChat,
  onOpenPlugins,
  onOpenPinned,
  onOpenSettings,
  onExpand,
}: {
  shell: RailShellState;
  pinned: ProjectRailSurfaceEntry[];
  activeDestination:
    | "projects"
    | "chat"
    | "nexus"
    | "action-board"
    | "plugins"
    | "other";
  ready: boolean;
  editor?: { active: boolean; open(): void };
  projects?: {
    entry?: ProjectRailSurfaceEntry;
    active: boolean;
    renderCount(render: (count: number) => ReactNode): ReactNode;
    open(): void;
  };
  nexus?: {
    entry: ProjectRailSurfaceEntry;
    active: boolean;
    open(): void;
  };
  actionBoard?: {
    entry: ProjectRailSurfaceEntry;
    active: boolean;
    open(): void;
  };
  /** Collapsed-state hover peek: renders `domain`'s panel in a flyout. */
  renderPeek?: (domain: RailDomain) => ReactNode;
  onOpenChat: () => void;
  onNewChat: () => void;
  onOpenPlugins: () => void;
  onOpenPinned: (entry: ProjectRailSurfaceEntry) => void;
  onOpenSettings: () => void;
  onExpand: () => void;
}) {
  const canonicalIds = new Set<string>(
    [
      projects?.entry?.id,
      nexus?.entry.id,
      actionBoard?.entry.id,
    ].filter((id): id is string => Boolean(id)),
  );
  const extraPinned = pinned.filter((entry) => !canonicalIds.has(entry.id));
  const ProjectsIcon = projects?.entry?.Icon ?? FolderKanban;
  const NexusIcon = nexus?.entry.Icon ?? Network;
  const BoardIcon = actionBoard?.entry.Icon ?? ClipboardList;

  return (
    <div
      className="lens-rail-spine"
      data-testid="rail-spine"
      data-rail-mode={shell.mode}
    >
      {projects ? (
        projects.renderCount((count) => (
          <SpineButton
            label="Projects"
            description={
              count ? `${count} need${count === 1 ? "s" : ""} you` : undefined
            }
            active={projects.active || activeDestination === "projects"}
            onClick={projects.open}
          >
            <ProjectsIcon className="lens-rail-icon" />
          </SpineButton>
        ))
      ) : (
        <SpineButton
          label="Projects"
          active={activeDestination === "projects"}
          onClick={onOpenChat}
        >
          <FolderKanban className="lens-rail-icon" />
        </SpineButton>
      )}
      {egregoreChatEnabled && <SpineButton
        label="Chat"
        active={activeDestination === "chat"}
        peek={renderPeek?.("sessions")}
        onClick={onOpenChat}
      >
        <MessageSquare className="lens-rail-icon" />
      </SpineButton>}
      {editor ? (
        <SpineButton label={FILES_IN_CENTER_TITLE} active={editor.active} onClick={editor.open}>
          <FilePenLine className="lens-rail-icon" aria-hidden="true" />
        </SpineButton>
      ) : null}
      {nexus ? (
        <SpineButton
          label="Nexus"
          active={nexus.active || activeDestination === "nexus"}
          peek={renderPeek?.("ext:lens.nexus")}
          onClick={nexus.open}
        >
          <NexusIcon className="lens-rail-icon" />
        </SpineButton>
      ) : null}
      {actionBoard ? (
        <SpineButton
          label="Action Board"
          active={actionBoard.active || activeDestination === "action-board"}
          onClick={actionBoard.open}
        >
          <BoardIcon className="lens-rail-icon" />
        </SpineButton>
      ) : null}
      {egregoreChatEnabled && <SpineButton
        label="New agent session"
        disabled={!ready}
        onClick={onNewChat}
      >
        <Plus className="lens-rail-icon" />
      </SpineButton>}
      <SpineButton
        label="Plugins"
        active={activeDestination === "plugins"}
        peek={renderPeek?.("extensions")}
        onClick={onOpenPlugins}
      >
        <Puzzle className="lens-rail-icon" />
      </SpineButton>
      {extraPinned.length > 0 ? <div className="lens-spine-divider" /> : null}
      {extraPinned.map((entry) => {
        const Icon = entry.Icon;
        return (
          <SpineButton
            key={entry.id}
            label={entry.label}
            peek={renderPeek?.(`ext:${entry.ownerId}`)}
            onClick={() => onOpenPinned(entry)}
          >
            <Icon className="lens-rail-icon" />
          </SpineButton>
        );
      })}
      <div className="lens-spine-grow" />
      <div className="lens-spine-divider" />
      <SpineButton label="Settings" onClick={onOpenSettings}>
        <Settings className="lens-rail-icon" />
      </SpineButton>
      <SpineButton label="Expand rail" onClick={onExpand}>
        <PanelLeftOpen className="lens-rail-icon" />
      </SpineButton>
    </div>
  );
}

function SpineButton({
  label,
  description,
  active = false,
  disabled,
  peek,
  onClick,
  children,
}: {
  label: string;
  description?: string;
  active?: boolean;
  disabled?: boolean;
  peek?: ReactNode;
  onClick: () => void;
  children: React.ReactNode;
}) {
  const button = (
    <IconButton
      variant="ghost"
      size="icon"
      title={
        peek ? undefined : description ? `${label} · ${description}` : label
      }
      aria-label={label}
      aria-description={description}
      disabled={disabled}
      onClick={onClick}
      className="lens-spine-btn"
      data-rail-active={active ? "true" : "false"}
    >
      {children}
    </IconButton>
  );
  if (!peek) return button;
  return (
    <HoverCard openDelay={250} closeDelay={150}>
      <HoverCardTrigger asChild>{button}</HoverCardTrigger>
      <HoverCardContent
        side="right"
        align="start"
        className="lens-rail-peek-card"
      >
        <div className="lens-rail-peek-head">{label}</div>
        <div className="lens-rail-peek-body">{peek}</div>
      </HoverCardContent>
    </HoverCard>
  );
}
