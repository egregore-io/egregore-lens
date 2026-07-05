import {
  Bot,
  MessagesSquare,
  PanelLeftClose,
  Plus,
  Puzzle,
  Settings,
} from "lucide-react";
import { IconButton } from "@/ui/design/primitives";
import {
  activateRailDomain,
  type RailDomain,
  type RailShellState,
} from "@/stores/workbench/railShell";
import type { ProjectRailSurfaceEntry } from "./projectRailSlots";

// The 46px icon spine — the left rail's permanent floor (Earl 2026-07-05,
// internal/design/left-rail-spine.html). Top group: core domains (sessions,
// agents libraries) then PINNED extensions (pin = promote to a spine icon; the
// ✚ browser demotes). Bottom group: new chat, extension browser, settings,
// collapse. Clicking the active domain's icon while expanded collapses the
// panel; the spine itself only disappears via the full rail hide (left-region
// close).

export function RailSpine({
  shell,
  pinned,
  activeExtensionOwnerId,
  ready,
  running,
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
  onNewChat: () => void;
  onOpenPinned: (entry: ProjectRailSurfaceEntry) => void;
  onOpenSettings: () => void;
  onCollapse: () => void;
}) {
  const domainActive = (domain: RailDomain) =>
    shell.mode === "expanded" && shell.domain === domain;
  return (
    <div className="lens-rail-spine" data-testid="rail-spine">
      <SpineButton
        label="Sessions"
        active={domainActive("sessions")}
        onClick={() => activateRailDomain("sessions")}
      >
        <MessagesSquare className="lens-rail-icon" />
        {running > 0 ? <span className="lens-spine-dot" aria-hidden /> : null}
      </SpineButton>
      <SpineButton
        label="Agents"
        active={domainActive("agents")}
        onClick={() => activateRailDomain("agents")}
      >
        <Bot className="lens-rail-icon" />
      </SpineButton>
      {pinned.length > 0 ? <div className="lens-spine-divider" /> : null}
      {pinned.map((entry) => {
        const Icon = entry.Icon;
        return (
          <SpineButton
            key={entry.id}
            label={entry.label}
            active={
              domainActive(`ext:${entry.ownerId}`) ||
              entry.ownerId === activeExtensionOwnerId
            }
            onClick={() => onOpenPinned(entry)}
          >
            <Icon className="lens-rail-icon" />
          </SpineButton>
        );
      })}
      <div className="lens-spine-divider" />
      <SpineButton label="New chat" disabled={!ready} onClick={onNewChat}>
        <Plus className="lens-rail-icon" />
      </SpineButton>
      <div className="lens-spine-grow" />
      <SpineButton
        label="Extensions"
        active={domainActive("extensions")}
        onClick={() => activateRailDomain("extensions")}
      >
        <Puzzle className="lens-rail-icon" />
      </SpineButton>
      <SpineButton label="Settings" onClick={onOpenSettings}>
        <Settings className="lens-rail-icon" />
      </SpineButton>
      <SpineButton
        label={shell.mode === "expanded" ? "Collapse rail" : "Hide rail"}
        onClick={onCollapse}
      >
        <PanelLeftClose className="lens-rail-icon" />
      </SpineButton>
    </div>
  );
}

function SpineButton({
  label,
  active = false,
  disabled,
  onClick,
  children,
}: {
  label: string;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <IconButton
      variant="ghost"
      size="icon"
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className="lens-spine-btn"
      data-rail-active={active ? "true" : "false"}
    >
      {children}
    </IconButton>
  );
}
