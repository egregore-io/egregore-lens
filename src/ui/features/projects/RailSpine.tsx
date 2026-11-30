import type { ReactNode } from "react";
import {
  Bot,
  MessagesSquare,
  PanelLeftClose,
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
import {
  activateRailDomain,
  type RailDomain,
  type RailShellState,
} from "@/stores/workbench/railShell";
import type { ProjectRailSurfaceEntry } from "./projectRailSlots";

// The 46px icon spine — the left rail's permanent floor (Owner 2026-07-05,
// internal/design/left-rail-spine.html). Order per the prototype: PINNED
// EXTENSIONS on top, then the core domains (sessions, agents libraries), then
// new chat; bottom utility group: extension browser, settings, collapse.
// Collapsed to spine-only, hovering a domain icon peeks that domain's panel
// in a flyout (HoverCard primitive) — clicking pins it open.

export function RailSpine({
  shell,
  pinned,
  activeExtensionOwnerId,
  ready,
  running,
  projects,
  renderPeek,
  onNewChat,
  onOpenPinned,
  onOpenSettings,
  onCollapse,
}: {
  shell: RailShellState;
  pinned: ProjectRailSurfaceEntry[];
  /** Extension owning the active main surface (its pinned icon highlights). */
  activeExtensionOwnerId: string | null;
  ready: boolean;
  /** Number of running sessions — surfaces as a live dot on ◆ Sessions. */
  running: number;
  projects?: {
    entry: ProjectRailSurfaceEntry;
    active: boolean;
    renderCount(render: (count: number) => ReactNode): ReactNode;
    open(): void;
  };
  /** Collapsed-state hover peek: renders `domain`'s panel in a flyout.
   * Undefined while expanded (the real panel is already visible). */
  renderPeek?: (domain: RailDomain) => ReactNode;
  onNewChat: () => void;
  onOpenPinned: (entry: ProjectRailSurfaceEntry) => void;
  onOpenSettings: () => void;
  onCollapse: () => void;
}) {
  const domainActive = (domain: RailDomain) =>
    shell.mode === "expanded" && shell.domain === domain;
  const pinnedExtensions = pinned.filter((entry) => entry.id !== projects?.entry.id);
  const ProjectsIcon = projects?.entry.Icon;
  return (
    <div className="lens-rail-spine" data-testid="rail-spine">
      {projects && ProjectsIcon && projects.renderCount((count) => (
        <SpineButton
          label="Projects"
          description={count ? `${count} need${count === 1 ? "s" : ""} you` : undefined}
          active={projects.active}
          onClick={projects.open}
        >
          <ProjectsIcon className="lens-rail-icon" />
          {count > 0 && <span aria-hidden className="lens-spine-needs-count">{count}</span>}
        </SpineButton>
      ))}
      {pinnedExtensions.map((entry) => {
        const Icon = entry.Icon;
        return (
          <SpineButton
            key={entry.id}
            label={entry.label}
            active={
              domainActive(`ext:${entry.ownerId}`) ||
              entry.ownerId === activeExtensionOwnerId
            }
            peek={renderPeek?.(`ext:${entry.ownerId}`)}
            onClick={() => onOpenPinned(entry)}
          >
            <Icon className="lens-rail-icon" />
          </SpineButton>
        );
      })}
      {pinnedExtensions.length > 0 || projects ? <div className="lens-spine-divider" /> : null}
      <SpineButton
        label="Sessions"
        active={domainActive("sessions")}
        peek={renderPeek?.("sessions")}
        onClick={() => activateRailDomain("sessions")}
      >
        <MessagesSquare className="lens-rail-icon" />
        {running > 0 ? <span className="lens-spine-dot" aria-hidden /> : null}
      </SpineButton>
      <SpineButton
        label="Agents"
        active={domainActive("agents")}
        peek={renderPeek?.("agents")}
        onClick={() => activateRailDomain("agents")}
      >
        <Bot className="lens-rail-icon" />
      </SpineButton>
      <div className="lens-spine-divider" />
      <SpineButton label="New chat" disabled={!ready} onClick={onNewChat}>
        <Plus className="lens-rail-icon" />
      </SpineButton>
      <div className="lens-spine-grow" />
      <SpineButton
        label="Extensions"
        active={domainActive("extensions")}
        peek={renderPeek?.("extensions")}
        onClick={() => activateRailDomain("extensions")}
      >
        <Puzzle className="lens-rail-icon" />
      </SpineButton>
      <SpineButton label="Settings" onClick={onOpenSettings}>
        <Settings className="lens-rail-icon" />
      </SpineButton>
      <SpineButton
        label={shell.mode === "expanded" ? "Collapse rail" : "Expand rail"}
        onClick={onCollapse}
      >
        {shell.mode === "expanded" ? (
          <PanelLeftClose className="lens-rail-icon" />
        ) : (
          <PanelLeftOpen className="lens-rail-icon" />
        )}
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
      title={peek ? undefined : description ? `${label} · ${description}` : label}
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
