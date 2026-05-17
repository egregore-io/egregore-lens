import { getCurrentWindow } from "@tauri-apps/api/window";
import { FileJson2, Menu, Minus, Square, X } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { openContextExplorerWindow } from "@/surfaces/context/contextExplorerWindow";
import { useLayoutMax } from "./LayoutMaxContext";
import { useAppPage } from "./AppPageContext";

// Custom title bar — replaces the default OS chrome (decorations:false in
// tauri.conf.json) with a Starship-shaped breadcrumb + native-style window
// controls. Drag region covers the whole row except interactive elements.
//
// Back/forward navigation lives at the head of the left rail (ProjectsRail);
// the leading title-bar burger is the app/File menu, not a panel toggle.

export interface TitleBarProps {
  profileName?: string | null;
  sessionTitle?: string | null;
  cwd?: string | null;
  onProfileClick?: () => void;
  onSessionClick?: () => void;
  onCwdClick?: () => void;
}

export function TitleBar({
  profileName,
  sessionTitle,
  cwd,
  onProfileClick,
  onSessionClick,
  onCwdClick,
}: TitleBarProps) {
  const runWindowCommand = (command: "minimize" | "maximize" | "close") => {
    if (window.lensElectron) {
      void window.lensElectron.windowCommand(command);
      return;
    }
    const win = getCurrentWindow();
    if (command === "minimize") void win.minimize();
    if (command === "maximize") void win.toggleMaximize();
    if (command === "close") void win.close();
  };
  const onMin = () => runWindowCommand("minimize");
  const onMax = () => runWindowCommand("maximize");
  const onClose = () => runWindowCommand("close");
  const { toggleRail, railOpen, sideOpen, toggleSide } = useLayoutMax();
  const { activePage } = useAppPage();
  // When both side rails are closed the work area below blends into one
  // continuous panel; the title bar should hand off cleanly with no seam.
  const seamless = !railOpen && !sideOpen;
  const activateContextExplorerPanel = () => {
    window.dispatchEvent(
      new CustomEvent("lens:activate-surface", {
        detail: { surfaceId: "context_explorer", reveal: true },
      }),
    );
  };
  const openContextExplorer = () => {
    if (activePage) return;
    void openContextExplorerWindow().catch(() => {
      if (!sideOpen) toggleSide();
      activateContextExplorerPanel();
      window.requestAnimationFrame(activateContextExplorerPanel);
    });
  };

  return (
    <div
      data-tauri-drag-region
      className={`flex h-8 shrink-0 select-none items-center gap-1 px-2 text-xs ${
        seamless ? "bg-panel" : "border-b border-border bg-card"
      }`}
    >
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className="flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground"
            title="File menu"
            aria-label="File menu"
          >
            <Menu className="size-3.5" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-48">
          <DropdownMenuLabel>File</DropdownMenuLabel>
          <DropdownMenuItem disabled={Boolean(activePage)} onSelect={openContextExplorer}>
            <FileJson2 className="size-4" />
            Context Explorer
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={toggleRail}>
            {railOpen ? "Hide sidebar" : "Show sidebar"}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <div className="flex items-center gap-1.5">
        {profileName && (
          <Chip onClick={onProfileClick} title="Active profile">
            <span aria-hidden>◆</span>
            <span>{profileName}</span>
          </Chip>
        )}
        {profileName && <Sep />}
        <Chip
          onClick={onSessionClick ?? openContextExplorer}
          title={
            activePage
              ? "Context Explorer is unavailable on marketplace pages"
              : "Context cycle - open Context Explorer"
          }
        >
          <span aria-hidden>⌥</span>
          <span>{sessionTitle || "new"}</span>
        </Chip>
        {cwd && (
          <>
            <Sep />
            <Chip onClick={onCwdClick} title={cwd}>
              <span>{shortenCwd(cwd)}</span>
            </Chip>
          </>
        )}
      </div>

      <div className="flex-1" data-tauri-drag-region />

      <div className="flex items-center">
        <WindowButton onClick={onMin} title="Minimize">
          <Minus className="size-3.5" />
        </WindowButton>
        <WindowButton onClick={onMax} title="Maximize">
          <Square className="size-3" />
        </WindowButton>
        <WindowButton onClick={onClose} title="Close" danger>
          <X className="size-3.5" />
        </WindowButton>
      </div>
    </div>
  );
}

function Chip({
  children,
  onClick,
  title,
}: {
  children: React.ReactNode;
  onClick?: () => void;
  title?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className="flex items-center gap-1 rounded px-1.5 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
    >
      {children}
    </button>
  );
}

function Sep() {
  return (
    <span className="text-muted-foreground" data-tauri-drag-region>
      ·
    </span>
  );
}

function WindowButton({
  children,
  onClick,
  title,
  danger,
}: {
  children: React.ReactNode;
  onClick: () => void;
  title: string;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-label={title}
      className={`flex h-7 w-9 items-center justify-center text-muted-foreground hover:text-foreground ${
        danger ? "hover:bg-destructive hover:text-destructive-foreground" : "hover:bg-accent"
      }`}
    >
      {children}
    </button>
  );
}

function shortenCwd(cwd: string): string {
  const m = cwd.match(/^\/home\/[^/]+|^\/Users\/[^/]+/);
  return m ? cwd.replace(m[0], "~") : cwd;
}
