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
import type { AppPaneContributionId } from "@/ui/workbench/protocol";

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
  const hasActiveProfile = profiles.some(
    (profile) => profile.id === activeProfileId,
  );
  const showMarketplaceNavigation =
    activePage === "profiles" || activePage === "scaffolds";

  return (
    <div className="flex h-full min-w-0 flex-1 items-center gap-2 overflow-hidden">
      {showMarketplaceNavigation ? (
        <MarketplaceHeaderNavigation
          activePage={activePage}
          onNavigate={onNavigate}
        />
      ) : null}

      <div className="min-w-2 flex-1" />

      <div className="flex min-w-0 shrink items-center gap-2">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="lens-header-chip flex shrink-0 items-center gap-1.5 rounded-md px-2 font-medium text-foreground hover:bg-accent"
          onClick={onManage}
          title="Manage marketplace"
        >
          <Settings className="size-3.5" />
          <span>Manage</span>
        </Button>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="lens-header-select hidden w-[clamp(8rem,18vw,15rem)] max-w-full min-w-0 shrink items-center justify-between gap-2 rounded-md border bg-secondary px-2 text-muted-foreground outline-none hover:text-foreground disabled:opacity-60 sm:flex"
              disabled={profiles.length === 0}
              title="Egregore profile"
            >
              <span className="truncate">{activeProfileName}</span>
              <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-64">
            <DropdownMenuLabel>Profiles</DropdownMenuLabel>
            {profiles.length === 0 ? (
              <DropdownMenuItem disabled>{activeProfileName}</DropdownMenuItem>
            ) : (
              <>
                {activeProfileId && !hasActiveProfile ? (
                  <DropdownMenuCheckboxItem checked>
                    {activeProfileName}
                  </DropdownMenuCheckboxItem>
                ) : null}
                {profiles.map((profile) => (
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
      className="lens-header-pill-group shrink-0"
    >
      <MarketplaceHeaderNavigationItem
        active={activePage === "profiles"}
        icon={<Bot className="size-3.5" />}
        label="Profiles"
        onClick={() => onNavigate("profiles")}
      />
      <MarketplaceHeaderNavigationItem
        active={activePage === "scaffolds"}
        icon={<Blocks className="size-3.5" />}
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
      className={`lens-header-chip flex items-center gap-1.5 px-2 transition-colors ${
        active
          ? "bg-background text-foreground shadow-sm"
          : "text-muted-foreground hover:bg-accent hover:text-foreground"
      }`}
    >
      {icon}
      <span>{label}</span>
    </Button>
  );
}
