import type { ReactNode } from "react";
import { Blocks, Bot, ChevronDown, Settings } from "lucide-react";
import {
  Button,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/ui/design/primitives";
import type { ProfileMeta } from "@/ports";
import { selectableProfiles } from "@/stores/ai/profiles/backgroundProfiles";
import type { AppPaneContributionId } from "@/ui/workbench/protocol";
import "./header-controls.css";

type AppPage = AppPaneContributionId;

export type MarketplaceHeaderControlsProps = {
  activePage: AppPage;
  activeProfileId: string;
  activeProfileName: string;
  profiles: ProfileMeta[];
  onManage: () => void;
  onNavigate: (page: AppPage) => void;
  onProfileSelect: (profileId: string) => void;
};

export function MarketplaceHeaderControls({
  activePage,
  activeProfileId,
  activeProfileName,
  profiles,
  onManage,
  onNavigate,
  onProfileSelect,
}: MarketplaceHeaderControlsProps) {
  // Background/system profiles are not user-pickable; keep them out of the menu.
  const selectable = selectableProfiles(profiles);
  const hasActiveProfile = selectable.some(
    (profile) => profile.id === activeProfileId,
  );
  const showMarketplaceNavigation =
    activePage === "profiles" || activePage === "scaffolds";

  return (
    <div className="u-row u-flex-1 u-gap-2 lens-header-marketplace-controls">
      {showMarketplaceNavigation ? (
        <MarketplaceHeaderNavigation
          activePage={activePage}
          onNavigate={onNavigate}
        />
      ) : null}

      <div className="lens-header-marketplace-spacer u-flex-1" />

      <div className="u-row u-gap-2">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="lens-header-chip lens-header-manage-chip"
          onClick={onManage}
          title="Manage marketplace"
        >
          <Settings className="lens-shell-glyph-sm" />
          <span>Manage</span>
        </Button>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="lens-header-select lens-header-profile-select"
              disabled={selectable.length === 0}
              title="Egregore profile"
            >
              <span className="u-truncate">{activeProfileName}</span>
              <ChevronDown className="lens-shell-glyph-sm lens-shell-glyph-muted u-shrink-0" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="lens-header-menu-profiles">
            <DropdownMenuLabel>Profiles</DropdownMenuLabel>
            {selectable.length === 0 ? (
              <DropdownMenuItem disabled>{activeProfileName}</DropdownMenuItem>
            ) : (
              <>
                {activeProfileId && !hasActiveProfile ? (
                  <DropdownMenuCheckboxItem checked>
                    {activeProfileName}
                  </DropdownMenuCheckboxItem>
                ) : null}
                {selectable.map((profile) => (
                  <DropdownMenuCheckboxItem
                    key={profile.id}
                    checked={profile.id === activeProfileId}
                    onCheckedChange={() => onProfileSelect(profile.id)}
                  >
                    {profile.name}
                  </DropdownMenuCheckboxItem>
                ))}
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}

function MarketplaceHeaderNavigation({
  activePage,
  onNavigate,
}: {
  activePage: AppPage;
  onNavigate: (page: AppPage) => void;
}) {
  return (
    <nav
      aria-label="Profile sections"
      className="lens-header-pill-group u-shrink-0"
    >
      <MarketplaceHeaderNavigationItem
        active={activePage === "profiles"}
        icon={<Bot className="lens-shell-glyph-sm" />}
        label="Profiles"
        onClick={() => onNavigate("profiles")}
      />
      <MarketplaceHeaderNavigationItem
        active={activePage === "scaffolds"}
        icon={<Blocks className="lens-shell-glyph-sm" />}
        label="Scaffolds"
        onClick={() => onNavigate("scaffolds")}
      />
    </nav>
  );
}

function MarketplaceHeaderNavigationItem({
  active,
  icon,
  label,
  onClick,
}: {
  active: boolean;
  icon: ReactNode;
  label: string;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      variant="ghost"
      size="xs"
      className="lens-header-chip lens-header-nav-chip"
      data-active={active ? "true" : "false"}
    >
      {icon}
      <span>{label}</span>
    </Button>
  );
}
