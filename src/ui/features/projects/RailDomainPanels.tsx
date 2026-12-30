import { Blocks, Bot, Sparkles } from "lucide-react";
import { Button } from "@/ui/design/primitives";

// Domain panels for the collapsible-spine rail. These replace the old
// Extensions/Agents nav-tree folds: each is the whole panel for its spine
// icon, not a collapsible group inside a shared column.

/** ◯ Agents — the profile/scaffold LIBRARIES. This panel is for SETTING
 * profiles and scaffold definitions; a running session's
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

function PanelRow({
  icon,
  label,
  active = false,
  onClick,
  right,
}: {
  icon: React.ReactNode;
  label: string;
  active?: boolean;
  onClick?: () => void;
  right?: React.ReactNode;
}) {
  return (
    <div className="lens-rail-nav-item-row">
      <Button
        variant="ghost"
        size="sm"
        onClick={onClick}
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
