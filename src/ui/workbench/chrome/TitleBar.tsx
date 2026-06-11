import { FileJson2, Menu, Minus, Square, X } from "lucide-react";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  IconButton,
} from "@/ui/design/primitives";
import { useLayoutMax, useLayoutPort } from "@/stores/workbench/layout";
import { useWindowPort } from "@/stores/workbench/windows";
import { requestPaneActivation } from "@/ui/workbench/routing";
import {
  activePaneContributionIdForState,
  isAppPaneContributionId,
} from "@/ui/workbench/protocol";

// Custom title bar — replaces the default OS chrome (decorations:false in
// tauri.conf.json) with a Starship-shaped breadcrumb + native-style window
// controls. Drag region covers the whole row except interactive elements.
//
// Back/forward navigation lives at the head of the left rail (ProjectsRail);
// the leading title-bar burger is the app/File menu, not a panel toggle.

export interface TitleBarProps {
  profileName?: string | null;
  sessionTitle?: string | null;
  sessionCycle?: number | null;
  cwd?: string | null;
  onProfileClick?: () => void;
  onSessionClick?: () => void;
  onCwdClick?: () => void;
}

export function TitleBar({
  profileName,
  sessionTitle,
  sessionCycle,
  cwd,
  onProfileClick,
  onSessionClick,
  onCwdClick,
}: TitleBarProps) {
  const windows = useWindowPort();
  const runWindowCommand = (command: "minimize" | "maximize" | "close") => {
    void windows.runNativeWindowCommand(command);
  };
  const onMin = () => runWindowCommand("minimize");
  const onMax = () => runWindowCommand("maximize");
  const onClose = () => runWindowCommand("close");
  const { setSlotOpen } = useLayoutMax();
  const layout = useLayoutPort();
  const railOpen = layout.state.regions.left.mode === "open";
  const sideOpen = layout.state.regions.right.mode === "open";
  const toggleRail = () => {
    if (railOpen) {
      layout.closeRegion("left");
      setSlotOpen("left", false);
      return;
    }
    layout.restoreRegion("left");
    setSlotOpen("left", true);
  };
  const activePaneIsAppPane = isAppPaneContributionId(
    activePaneContributionIdForState(windows),
  );
  // When both side rails are closed the work area below blends into one
  // continuous panel; the title bar should hand off cleanly with no seam.
  const seamless = !railOpen && !sideOpen;
  const openContextExplorer = () => {
    if (activePaneIsAppPane) return;
    requestPaneActivation("context_explorer");
  };
  const floatContextExplorer = () => {
    if (activePaneIsAppPane) return;
    requestPaneActivation("context_explorer", { floating: true });
  };
  const openContextExplorerWindow = () => {
    if (activePaneIsAppPane) return;
    void windows.openNativePaneWindow({
      paneId: "context_explorer",
      title: "Context Explorer",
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
          <IconButton
            type="button"
            variant="ghost"
            size="icon-xs"
            className="flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground"
            title="File menu"
            aria-label="File menu"
          >
            <Menu className="size-3.5" />
          </IconButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-48">
          <DropdownMenuLabel>File</DropdownMenuLabel>
          <DropdownMenuItem
            disabled={activePaneIsAppPane}
            onSelect={openContextExplorer}
          >
            <FileJson2 className="size-4" />
            Context Explorer
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={activePaneIsAppPane}
            onSelect={floatContextExplorer}
          >
            <FileJson2 className="size-4" />
            Float Context Explorer
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={activePaneIsAppPane}
            onSelect={openContextExplorerWindow}
          >
            <FileJson2 className="size-4" />
            Context Explorer Window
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
            activePaneIsAppPane
              ? "Context Explorer is unavailable on marketplace pages"
              : sessionCycle != null
                ? `Context cycle ${sessionCycle} - open Context Explorer`
                : "Open Context Explorer"
          }
        >
          <span aria-hidden>⌥</span>
          <span>{sessionTitle || "New conversation"}</span>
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
        <WindowButton onClick={onClose} title="Close">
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
    <Button
      type="button"
      onClick={onClick}
      title={title}
      variant="ghost"
      size="xs"
      className="flex items-center gap-1 rounded px-1.5 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
    >
      {children}
    </Button>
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
}: {
  children: React.ReactNode;
  onClick: () => void;
  title: string;
}) {
  return (
    <IconButton
      type="button"
      onClick={onClick}
      title={title}
      aria-label={title}
      variant="ghost"
      size="icon"
      className="flex h-7 w-9 items-center justify-center text-muted-foreground hover:bg-accent hover:text-foreground"
    >
      {children}
    </IconButton>
  );
}

function shortenCwd(cwd: string): string {
  const m = cwd.match(/^\/home\/[^/]+|^\/Users\/[^/]+/);
  return m ? cwd.replace(m[0], "~") : cwd;
}
