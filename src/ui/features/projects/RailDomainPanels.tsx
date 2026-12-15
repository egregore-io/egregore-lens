import {
  Blocks,
  Bot,
  Network,
  Pin,
  PinOff,
  Sparkles,
  Wrench,
} from "lucide-react";
import { Button, IconButton } from "@/ui/design/primitives";
import type { ProjectRailSurfaceEntry } from "./projectRailSlots";

// Domain panels for the collapsible-spine rail. These replace the old
// Extensions/Agents nav-tree folds: each is the whole panel for its spine
// icon, not a collapsible group inside a shared column.

/** ◯ Agents — the profile/scaffold LIBRARIES. This panel is for SETTING
 * profiles and scaffold definitions (Owner 2026-07-05); a running session's
 * effective profile/scaffold state is the session brief's job, never here. */
export function AgentsDomainPanel({
  profilesActive,
  scaffoldsActive,
  onOpenAgents,
  onOpenProfiles,
  onOpenScaffolds,
}: {
  profilesActive: boolean;
  scaffoldsActive: boolean;
  onOpenAgents: () => void;
  onOpenProfiles: () => void;
  onOpenScaffolds: () => void;
}) {
  return (
    <div className="lens-rail-domain-panel" data-rail-domain="agents">
      <div className="lens-rail-panel-title">Agents</div>
      <div className="lens-rail-nav">
        <PanelRow
          icon={<Sparkles className="lens-rail-icon" />}
          label="Profiles"
          active={profilesActive}
          onClick={onOpenProfiles}
        />
        <PanelRow
          icon={<Blocks className="lens-rail-icon" />}
          label="Scaffolds"
          active={scaffoldsActive}
          onClick={onOpenScaffolds}
        />
        <PanelRow
          icon={<Bot className="lens-rail-icon" />}
          label="Open Agents"
          onClick={onOpenAgents}
        />
      </div>
      <div className="lens-rail-panel-note">
        Libraries: configure profiles and scaffold definitions. A running
        session&rsquo;s current state lives in its session brief.
      </div>
    </div>
  );
}

/** ✚ Extensions — the browser. Pinning promotes an extension surface to its
 * own spine icon (the existing pin contract); unpinning retreats it here. */
export function ExtensionsDomainPanel({
  phone = false,
  pinnedSurfaces,
  groupedSurfaces,
  activeSurfaceKey,
  onOpenSurface,
  onTogglePin,
  onOpenCatalog,
}: {
  phone?: boolean;
  pinnedSurfaces: ProjectRailSurfaceEntry[];
  groupedSurfaces: ProjectRailSurfaceEntry[];
  activeSurfaceKey: string | null;
  onOpenSurface: (ownerId: string, surfaceId: string) => void;
  onTogglePin: (surfaceId: string) => void;
  onOpenCatalog: () => void;
}) {
  if (phone) {
    return (
      <nav aria-label="Installed plugins" className="lens-ws-destinations">
        {[...pinnedSurfaces, ...groupedSurfaces].map(({ id, label, Icon, ownerId, surfaceId }) => (
          <button
            key={id}
            className="lens-ws-tab"
            aria-current={activeSurfaceKey === id ? "page" : undefined}
            onClick={() => onOpenSurface(ownerId, surfaceId)}
          >
            <Icon /><span>{label}</span>
          </button>
        ))}
        <button className="lens-ws-tab" onClick={onOpenCatalog}>
          <Blocks /><span>Browse plugins</span>
        </button>
      </nav>
    );
  }
  return (
    <div className="lens-rail-domain-panel" data-rail-domain="extensions">
      <div className="lens-rail-panel-title">Extensions</div>
      <div className="lens-rail-nav">
        {pinnedSurfaces.length > 0 ? (
          <>
            <div className="lens-rail-panel-section">Pinned — on the spine</div>
            {pinnedSurfaces.map((entry) => (
              <ExtensionRow
                key={entry.id}
                entry={entry}
                pinned
                active={activeSurfaceKey === entry.id}
                onOpen={() => onOpenSurface(entry.ownerId, entry.surfaceId)}
                onTogglePin={() => onTogglePin(entry.id)}
              />
            ))}
          </>
        ) : null}
        {groupedSurfaces.length > 0 ? (
          <>
            <div className="lens-rail-panel-section">Installed</div>
            {groupedSurfaces.map((entry) => (
              <ExtensionRow
                key={entry.id}
                entry={entry}
                pinned={false}
                active={activeSurfaceKey === entry.id}
                onOpen={() => onOpenSurface(entry.ownerId, entry.surfaceId)}
                onTogglePin={() => onTogglePin(entry.id)}
              />
            ))}
          </>
        ) : null}
        <div className="lens-rail-panel-section">Coming soon</div>
        <PanelRow
          icon={<Wrench className="lens-rail-icon" />}
          label="Tools"
          disabled
        />
        <PanelRow
          icon={<Network className="lens-rail-icon" />}
          label="MCPs"
          disabled
        />
        <div className="lens-rail-divider" />
        <PanelRow
          icon={<Blocks className="lens-rail-icon" />}
          label="Open Extensions"
          onClick={onOpenCatalog}
        />
      </div>
    </div>
  );
}

function ExtensionRow({
  entry,
  pinned,
  active,
  onOpen,
  onTogglePin,
}: {
  entry: ProjectRailSurfaceEntry;
  pinned: boolean;
  active: boolean;
  onOpen: () => void;
  onTogglePin: () => void;
}) {
  const Icon = entry.Icon;
  return (
    <PanelRow
      icon={<Icon className="lens-rail-icon" />}
      label={entry.label}
      active={active}
      onClick={onOpen}
      right={
        <IconButton
          variant="ghost"
          size="icon-xs"
          onClick={(e) => {
            e.stopPropagation();
            onTogglePin();
          }}
          title={pinned ? "Unpin from spine" : "Pin to spine"}
          aria-label={pinned ? "Unpin extension" : "Pin extension"}
          className="lens-rail-row-action lens-rail-row-reveal lens-rail-muted"
        >
          {pinned ? (
            <PinOff className="lens-rail-icon-xs" />
          ) : (
            <Pin className="lens-rail-icon-xs" />
          )}
        </IconButton>
      }
    />
  );
}

function PanelRow({
  icon,
  label,
  active = false,
  disabled,
  onClick,
  right,
}: {
  icon: React.ReactNode;
  label: string;
  active?: boolean;
  disabled?: boolean;
  onClick?: () => void;
  right?: React.ReactNode;
}) {
  return (
    <div className="lens-rail-nav-item-row">
      <Button
        variant="ghost"
        size="sm"
        onClick={onClick}
        disabled={disabled}
        className="lens-rail-label lens-rail-nav-item lens-rail-strong"
        data-rail-active={active ? "true" : "false"}
      >
        <span className="lens-rail-item-lead">{icon}</span>
        <span className="lens-rail-item-mid">{label}</span>
      </Button>
      {right ? <span className="lens-rail-item-trail">{right}</span> : null}
    </div>
  );
}
