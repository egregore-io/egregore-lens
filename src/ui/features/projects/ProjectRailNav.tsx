import {
  ArrowLeft,
  Blocks,
  Bot,
  Network,
  Pin,
  PinOff,
  Plug,
  Search,
  Sparkles,
  Wrench,
} from "lucide-react";
import { Button, IconButton } from "@/ui/design/primitives";
import { buildRailNestingContract } from "@/ui/workbench/contracts";
import type { ProjectRailSurfaceEntry } from "./projectRailSlots";

function SurfacePinButton({
  pinned,
  onToggle,
}: {
  pinned: boolean;
  onToggle: () => void;
}) {
  return (
    <IconButton
      variant="ghost"
      size="icon-xs"
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
      title={pinned ? "Unpin" : "Pin"}
      aria-label={pinned ? "Unpin extension" : "Pin extension"}
      className="lens-rail-row-action lens-rail-row-reveal lens-rail-muted"
    >
      {pinned ? (
        <PinOff className="lens-rail-icon-xs" />
      ) : (
        <Pin className="lens-rail-icon-xs" />
      )}
    </IconButton>
  );
}

export function PinnedSurfacesNav({
  surfaces,
  activeSurfaceKey,
  onOpenSurface,
  onTogglePin,
}: {
  surfaces: ProjectRailSurfaceEntry[];
  activeSurfaceKey: string | null;
  onOpenSurface: (ownerId: string, surfaceId: string) => void;
  onTogglePin: (surfaceId: string) => void;
}) {
  if (surfaces.length === 0) return null;
  return (
    <>
      {surfaces.map((surface) => {
        const Icon = surface.Icon;
        return (
          <NavItem
            key={surface.id}
            icon={<Icon className="lens-rail-icon" />}
            label={surface.label}
            active={activeSurfaceKey === surface.id}
            onClick={() => onOpenSurface(surface.ownerId, surface.surfaceId)}
            right={
              <SurfacePinButton
                pinned
                onToggle={() => onTogglePin(surface.id)}
              />
            }
          />
        );
      })}
    </>
  );
}

export function ContributedSurfacesNavGroup({
  activeSurfaceKey,
  groupLabel,
  open,
  active,
  surfaces,
  onToggle,
  onOpenCatalog,
  onOpenSurface,
  onTogglePin,
  isPinned,
}: {
  activeSurfaceKey: string | null;
  groupLabel: string;
  open: boolean;
  active: boolean;
  surfaces: ProjectRailSurfaceEntry[];
  onToggle: () => void;
  onOpenCatalog: () => void;
  onOpenSurface: (ownerId: string, surfaceId: string) => void;
  onTogglePin: (surfaceId: string) => void;
  isPinned: (surfaceId: string) => boolean;
}) {
  return (
    <div className="lens-rail-nav-group">
      <Button
        variant="ghost"
        size="sm"
        aria-expanded={open}
        onClick={onToggle}
        className="lens-rail-label lens-rail-group-toggle"
        data-rail-active={active ? "true" : "false"}
      >
        <Plug
          className="lens-rail-icon lens-rail-ext-icon"
          data-open={open ? "true" : "false"}
        />
        <span className="u-min-w-0 u-truncate">{groupLabel}</span>
      </Button>
      <div
        className="lens-rail-collapse"
        data-open={open ? "true" : "false"}
      >
        <div className="lens-rail-collapse-inner">
          {surfaces.map((surface) => {
            const Icon = surface.Icon;
            return (
              <NavItem
                key={surface.id}
                icon={<Icon className="lens-rail-icon" />}
                label={surface.label}
                active={activeSurfaceKey === surface.id}
                onClick={() => onOpenSurface(surface.ownerId, surface.surfaceId)}
                nested
                depth={1}
                right={
                  <SurfacePinButton
                    pinned={isPinned(surface.id)}
                    onToggle={() => onTogglePin(surface.id)}
                  />
                }
              />
            );
          })}
          <ComingSoonNavItem
            icon={<Wrench className="lens-rail-icon" />}
            label="Tools"
            nested
            depth={1}
          />
          <ComingSoonNavItem
            icon={<Network className="lens-rail-icon" />}
            label="MCPs"
            nested
            depth={1}
          />
          <NavItem
            icon={<Blocks className="lens-rail-icon" />}
            label="Open Extensions"
            onClick={onOpenCatalog}
            nested
            depth={1}
          />
        </div>
      </div>
    </div>
  );
}

export function AgentsNavGroup({
  active,
  open,
  profilesActive,
  scaffoldsActive,
  onOpenAgents,
  onOpenProfiles,
  onOpenScaffolds,
  onToggle,
}: {
  active: boolean;
  open: boolean;
  profilesActive: boolean;
  scaffoldsActive: boolean;
  onOpenAgents: () => void;
  onOpenProfiles: () => void;
  onOpenScaffolds: () => void;
  onToggle: () => void;
}) {
  return (
    <div className="lens-rail-nav-group">
      <Button
        variant="ghost"
        size="sm"
        aria-expanded={open}
        onClick={onToggle}
        className="lens-rail-label lens-rail-group-toggle"
        data-rail-active={active ? "true" : "false"}
      >
        <Bot
          className="lens-rail-icon lens-rail-agents-icon"
          data-open={open ? "true" : "false"}
        />
        <span className="u-min-w-0 u-truncate">Agents</span>
      </Button>
      <div
        className="lens-rail-collapse"
        data-open={open ? "true" : "false"}
      >
        <div className="lens-rail-collapse-inner">
          <NavItem
            icon={<Sparkles className="lens-rail-icon" />}
            label="Profiles"
            active={profilesActive}
            onClick={onOpenProfiles}
            nested
            depth={1}
          />
          <NavItem
            icon={<Blocks className="lens-rail-icon" />}
            label="Scaffolds"
            active={scaffoldsActive}
            onClick={onOpenScaffolds}
            nested
            depth={1}
          />
          <NavItem
            icon={<Bot className="lens-rail-icon" />}
            label="Open Agents"
            onClick={onOpenAgents}
            nested
            depth={1}
          />
        </div>
      </div>
    </div>
  );
}

export function PrimaryRailNav({
  onExit,
  ready,
  onNewChat,
  onSearch,
}: {
  onExit?: () => void;
  ready: boolean;
  onNewChat: () => void;
  onSearch: () => void;
}) {
  if (onExit) {
    return (
      <NavItem
        icon={<ArrowLeft className="lens-rail-icon" />}
        label="Back to chat"
        onClick={onExit}
      />
    );
  }

  // Rail wire 2a: identity header (sigil + wordmark), the primary New-chat
  // slab — ALWAYS MONOCHROME per Operator (white fill on dark, ink on light;
  // the theme accent never colors it) — and a field-shaped Search
  // affordance. Labels and handlers are unchanged.
  return (
    <div className="lens-rail-primary">
      <div className="lens-rail-identity">
        <span className="lens-rail-sigil" aria-hidden>
          <span className="lens-rail-sigil-mark" />
        </span>
        <span className="lens-rail-wordmark">Egregore Lens</span>
      </div>
      <button
        type="button"
        className="lens-rail-newchat"
        disabled={!ready}
        onClick={onNewChat}
        data-testid="rail-new-chat"
      >
        {/* Plain + glyph, not an icon (Operator). */}
        <span aria-hidden="true" className="lens-rail-newchat-plus">
          +
        </span>
        <span>New chat</span>
      </button>
      <button
        type="button"
        className="lens-rail-searchfield"
        onClick={onSearch}
        data-testid="rail-search"
      >
        <Search className="lens-rail-icon" />
        <span>Search</span>
      </button>
    </div>
  );
}

function NavItem({
  active = false,
  icon,
  label,
  onClick,
  disabled,
  right,
  nested = false,
  depth = 0,
}: {
  active?: boolean;
  icon: React.ReactNode;
  label: string;
  onClick?: () => void;
  disabled?: boolean;
  right?: React.ReactNode;
  nested?: boolean;
  depth?: number;
}) {
  const tone = nested ? "lens-rail-muted" : "lens-rail-strong";
  const nesting = depth > 0 ? buildRailNestingContract({ depth }) : null;

  // The row action (`right`, e.g. the pin) is a real <button>, so it must be a
  // SIBLING of the nav <button>, never a descendant — nested buttons are invalid
  // DOM (validateDOMNesting) and break click/focus semantics. The wrapper owns
  // the nesting indent and positions the action over the row's trailing edge.
  return (
    <div
      className={`lens-rail-nav-item-row ${nesting?.className ?? ""}`.trim()}
      style={nesting?.style}
    >
      <Button
        variant="ghost"
        size="sm"
        onClick={onClick}
        disabled={disabled}
        className={`lens-rail-label lens-rail-nav-item ${tone}`.trim()}
        data-rail-active={active ? "true" : "false"}
      >
        <span className="lens-rail-item-lead">{icon}</span>
        <span className="lens-rail-item-mid">{label}</span>
      </Button>
      {right ? <span className="lens-rail-item-trail">{right}</span> : null}
    </div>
  );
}

function ComingSoonNavItem({
  icon,
  label,
  nested = false,
  depth = 0,
}: {
  icon: React.ReactNode;
  label: string;
  nested?: boolean;
  depth?: number;
}) {
  const nesting = depth > 0 ? buildRailNestingContract({ depth }) : null;
  return (
    <Button
      variant="ghost"
      size="sm"
      disabled
      title={`${label} coming soon`}
      style={nesting?.style}
      className={`lens-rail-label lens-rail-coming-soon ${nesting?.className ?? ""}`.trim()}
      data-nested={nested ? "true" : "false"}
    >
      <span className="lens-rail-item-lead">{icon}</span>
      <span className="lens-rail-item-mid">{label}</span>
      <span className="lens-rail-item-trail lens-rail-coming-soon-tag">
        coming soon
      </span>
    </Button>
  );
}
