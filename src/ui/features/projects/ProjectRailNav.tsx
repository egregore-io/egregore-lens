import {
  Blocks,
  Bot,
  MessageSquarePlus,
  Network,
  Plug,
  Search,
  Sparkles,
  Wrench,
} from "lucide-react";
import { Button } from "@/ui/design/primitives";
import type { listExtensionSurfaces } from "@/stores/extensions";

export function ExtensionsNavGroup({
  activeExtensionSurfaceKey,
  extensionSurfaces,
  open,
  active,
  onToggle,
  onOpenExtensionSurface,
  onOpenExtensions,
}: {
  activeExtensionSurfaceKey: string | null;
  extensionSurfaces: ReturnType<typeof listExtensionSurfaces>;
  open: boolean;
  active: boolean;
  onToggle: () => void;
  onOpenExtensionSurface: (extensionId: string, surfaceId: string) => void;
  onOpenExtensions: () => void;
}) {
  return (
    <div className="flex flex-col gap-0.5">
      <Button
        variant="ghost"
        size="sm"
        aria-expanded={open}
        onClick={() => {
          onToggle();
          onOpenExtensions();
        }}
        className={`lens-rail-label min-h-0 justify-start gap-2 rounded-md px-2 py-1.5 text-foreground hover:bg-accent ${
          active ? "bg-accent" : ""
        }`}
      >
        <Plug
          className={`size-4 transition-transform duration-200 ${
            open ? "rotate-45 scale-110" : ""
          }`}
        />
        <span className="min-w-0 truncate">Extensions</span>
      </Button>
      <div
        className={`grid transition-[grid-template-rows,opacity] duration-200 ease-out ${
          open ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
        }`}
      >
        <div className="ml-6 flex min-h-0 flex-col gap-0.5 overflow-hidden border-l border-border/60 pl-2">
          {extensionSurfaces.map(({ extension, surface }) => {
            const Icon = extension.Icon;
            const key = `${extension.id}:${surface.id}`;
            return (
              <NavItem
                key={key}
                icon={<Icon className="size-4" />}
                label={surface.label}
                active={activeExtensionSurfaceKey === key}
                onClick={() => onOpenExtensionSurface(extension.id, surface.id)}
                nested
              />
            );
          })}
          <ComingSoonNavItem
            icon={<Wrench className="size-4" />}
            label="Tools"
            nested
          />
          <ComingSoonNavItem
            icon={<Network className="size-4" />}
            label="MCPs"
            nested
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
    <div className="flex flex-col gap-0.5">
      <Button
        variant="ghost"
        size="sm"
        aria-expanded={open}
        onClick={() => {
          onToggle();
          onOpenAgents();
        }}
        className={`lens-rail-label min-h-0 justify-start gap-2 rounded-md px-2 py-1.5 text-foreground hover:bg-accent ${
          active ? "bg-accent" : ""
        }`}
      >
        <Bot
          className={`size-4 transition-transform duration-200 ${
            open ? "scale-110" : ""
          }`}
        />
        <span className="min-w-0 truncate">Agents</span>
      </Button>
      <div
        className={`grid transition-[grid-template-rows,opacity] duration-200 ease-out ${
          open ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
        }`}
      >
        <div className="ml-6 flex min-h-0 flex-col gap-0.5 overflow-hidden border-l border-border/60 pl-2">
          <NavItem
            icon={<Sparkles className="size-4" />}
            label="Profiles"
            active={profilesActive}
            onClick={onOpenProfiles}
            nested
          />
          <NavItem
            icon={<Blocks className="size-4" />}
            label="Scaffolds"
            active={scaffoldsActive}
            onClick={onOpenScaffolds}
            nested
          />
        </div>
      </div>
    </div>
  );
}

export function PrimaryRailNav({
  ready,
  onNewChat,
  onSearch,
}: {
  ready: boolean;
  onNewChat: () => void;
  onSearch: () => void;
}) {
  return (
    <>
      <NavItem
        icon={<MessageSquarePlus className="size-4" />}
        label="New chat"
        disabled={!ready}
        onClick={onNewChat}
      />
      <NavItem
        icon={<Search className="size-4" />}
        label="Search"
        onClick={onSearch}
      />
    </>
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
}: {
  active?: boolean;
  icon: React.ReactNode;
  label: string;
  onClick?: () => void;
  disabled?: boolean;
  right?: React.ReactNode;
  nested?: boolean;
}) {
  const tone = nested ? "text-muted-foreground" : "text-foreground";

  return (
    <Button
      variant="ghost"
      size="sm"
      onClick={onClick}
      disabled={disabled}
      className={`lens-rail-label min-h-0 justify-start gap-2 rounded-md px-2 py-2 ${tone} hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50 ${
        active ? "bg-accent" : ""
      }`}
    >
      {icon}
      <span className="min-w-0 truncate">{label}</span>
      {right}
    </Button>
  );
}

function ComingSoonNavItem({
  icon,
  label,
  nested = false,
}: {
  icon: React.ReactNode;
  label: string;
  nested?: boolean;
}) {
  const tone = nested ? "text-muted-foreground/60" : "text-muted-foreground/70";

  return (
    <Button
      variant="ghost"
      size="sm"
      disabled
      title={`${label} coming soon`}
      className={`lens-rail-label min-h-0 cursor-not-allowed justify-start gap-2 rounded-md px-2 py-2 ${tone}`}
    >
      {icon}
      <span className="min-w-0 truncate">{label}</span>
      <span className="ml-auto shrink-0 text-xs text-muted-foreground/60">
        coming soon
      </span>
    </Button>
  );
}
