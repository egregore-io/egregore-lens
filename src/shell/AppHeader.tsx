import { useEffect } from "react";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Download,
  MoreHorizontal,
  PanelLeft,
  PanelRight,
  Play,
  SquareTerminal,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useWorkspace } from "@/workspace/WorkspaceProvider";
import { useLayoutMax } from "./LayoutMaxContext";
import { useHeaderPortal } from "./HeaderPortal";

// Window-spanning top bar at the Shell level (above the layout tree). One
// continuous strip across rail + content + side, so the rail controls
// visually sit at the left edge of the window even though they are not
// inside the rail. Closing the rail (drag-snap or toggle) doesn't move
// the controls — they stay put.
//
//   [rail toggles]  Title  ⋯              ▶  [◆ model ▾]   ⌧  [side toggle?]

export function AppHeader() {
  const { snapshot, activeProfile } = useWorkspace();
  const { dockOpen, toggleDock, railOpen, toggleRail, sideOpen, toggleSide } = useLayoutMax();
  const { setSideTabsTarget } = useHeaderPortal();
  const sessionTitle =
    snapshot?.episode != null ? `Cycle ${snapshot.episode}` : "New conversation";

  // Side width drops when the side panel closes so the right-side chrome
  // collapses to fit-content.
  useEffect(() => {
    if (!sideOpen) {
      document.documentElement.style.removeProperty("--side-width");
    }
  }, [sideOpen]);

  return (
    <div className="pointer-events-none absolute inset-x-0 top-0 z-50 flex h-9 items-center pr-2 text-xs">
      {/* Header is a transparent overlay sitting on top of the layout
          panels. Each control is `pointer-events-auto` so clicks land,
          but the strip itself shows whichever panel's bg is behind it —
          rail-control buttons sit over the rail (bg-card), title sits
          over the chat (bg-panel), side controls sit over the side.

          When the rail is open, this section reserves the rail's width
          via --rail-width so the title lands at the rail's right edge
          (matching the panel boundary below). When closed, the section
          collapses to fit-content and the title hugs the nav buttons. */}
      <div
        className="pointer-events-auto flex h-full shrink-0 items-center gap-1 overflow-hidden px-2"
        style={{ width: railOpen ? "var(--rail-width, 18%)" : undefined }}
      >
        <HeaderIcon
          title={railOpen ? "Hide sidebar" : "Show sidebar"}
          onClick={toggleRail}
          active={railOpen}
        >
          <PanelLeft className="size-3.5" />
        </HeaderIcon>
        <HeaderIcon title="Back" disabled>
          <ChevronLeft className="size-3.5" />
        </HeaderIcon>
        <HeaderIcon title="Forward" disabled>
          <ChevronRight className="size-3.5" />
        </HeaderIcon>
      </div>

      {/* Title section flows immediately after the nav buttons (or after
          the rail-control's reserved width when the rail is open). pl-3
          gives the title breathing room from whatever sits to its left
          instead of bumping up against the rail panel edge. */}
      <div className="pointer-events-auto flex h-full items-center gap-1 pl-5 pr-2">
        <span className="truncate font-medium">{sessionTitle}</span>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              title="Conversation menu"
              className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <MoreHorizontal className="size-3.5" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuItem disabled>
              <Download className="mr-2 size-3.5" />
              Export conversation
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem disabled>Rename…</DropdownMenuItem>
            <DropdownMenuItem disabled>Archive</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <div className="flex-1" />

      {/* Right-side controls cluster — wrapped so pointer-events-auto
          applies to all of them (the AppHeader root is pointer-events-
          none so the spacer doesn't trap clicks meant for the panels
          below the overlay). */}
      <div className="pointer-events-auto flex h-full items-center gap-1">
        <button
          type="button"
          title="Run last command (coming soon)"
          disabled
          className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
        >
          <Play className="size-3.5" />
        </button>

        <ModelChip provider={activeProfile?.bundle.provider ?? null} />

        <button
          type="button"
          title={dockOpen ? "Hide terminal" : "Open terminal"}
          aria-pressed={dockOpen}
          onClick={toggleDock}
          className={`flex size-6 items-center justify-center rounded hover:bg-accent hover:text-foreground ${
            dockOpen ? "bg-secondary text-foreground" : "text-muted-foreground"
          }`}
        >
          <SquareTerminal className="size-3.5" />
        </button>
      </div>

      {/* Side-tabs portal target — SlotFrame for the side slot renders its
          tab strip + chrome (Explorer / Notes / maximize / collapse) into
          this container. Width mirrors the side panel below via
          `--side-width`. When the side is closed the section collapses
          to fit-content (just enough for the open-side button). Bg is
          transparent so it inherits the AppHeader's bg-panel — matching
          the side panel below exactly with no chance of mismatched
          shades. */}
      <div
        ref={setSideTabsTarget}
        className="pointer-events-auto flex h-full shrink-0 items-center overflow-hidden bg-transparent transition-[width] duration-200 ease-out"
        style={{ width: sideOpen ? "var(--side-width, 30%)" : undefined }}
      >
        {!sideOpen && (
          <HeaderIcon title="Show side panel" onClick={toggleSide}>
            <PanelRight className="size-3.5" />
          </HeaderIcon>
        )}
      </div>
    </div>
  );
}

function ModelChip({ provider }: { provider: string | null }) {
  const label = provider ? formatModelLabel(provider) : "—";
  return (
    <button
      type="button"
      title={
        provider
          ? `Running ${provider} — click to switch (coming soon).`
          : "No active model"
      }
      className="flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
    >
      <span className="flex size-3.5 items-center justify-center text-foreground">
        ◆
      </span>
      <span>{label}</span>
      <ChevronDown className="size-3" />
    </button>
  );
}

function formatModelLabel(provider: string): string {
  return provider.split(":").pop() ?? provider;
}

function HeaderIcon({
  children,
  title,
  disabled,
  onClick,
  active,
}: {
  children: React.ReactNode;
  title: string;
  disabled?: boolean;
  onClick?: () => void;
  active?: boolean;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      disabled={disabled}
      onClick={onClick}
      className={`flex size-6 items-center justify-center rounded hover:bg-accent hover:text-foreground disabled:opacity-40 ${
        active ? "bg-secondary text-foreground" : "text-muted-foreground"
      }`}
    >
      {children}
    </button>
  );
}
