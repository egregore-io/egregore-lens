import { FileJson2, Menu, Minus, ScrollText, Square, X } from "lucide-react";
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
import { fireUserAction } from "@/stores/userActions";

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
    fireUserAction(() => windows.runNativeWindowCommand(command), {
      action: `window-${command}`,
      area: "native-window",
      details: { command },
      message: `Could not ${command} window.`,
    });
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
  const openContextExplorerWindow = () => {
    if (activePaneIsAppPane) return;
    fireUserAction(
      () =>
        windows.openNativePaneWindow({
          paneId: "context_explorer",
          title: "Context Explorer",
        }),
      {
        action: "open-context-explorer-window",
        area: "native-window",
        details: { paneId: "context_explorer" },
        message: "Could not open Context Explorer window.",
      },
    );
  };
  const openLogs = () => {
    layout.openSurface({
      kind: "logs",
      placement: "split",
      regionAffinity: "bottom",
      title: "Logs",
    });
  };

  return (
    <div
      data-tauri-drag-region
      data-seamless={seamless ? "true" : "false"}
      className="lens-shell-titlebar"
    >
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <IconButton
            type="button"
            variant="ghost"
            size="icon-xs"
            className="lens-shell-titlebar-menu-button"
            title="File menu"
            aria-label="File menu"
            data-testid="titlebar-file-menu"
          >
            <Menu className="lens-shell-glyph-sm" />
          </IconButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="lens-shell-menu-file">
          <DropdownMenuLabel>File</DropdownMenuLabel>
          <DropdownMenuItem
            disabled={activePaneIsAppPane}
            onSelect={openContextExplorer}
          >
            <FileJson2 className="lens-shell-glyph-md" />
            Context Explorer
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={activePaneIsAppPane}
            onSelect={openContextExplorerWindow}
          >
            <FileJson2 className="lens-shell-glyph-md" />
            Context Explorer Window
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={openLogs}>
            <ScrollText className="lens-shell-glyph-md" />
            Logs
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={toggleRail}>
            {railOpen ? "Hide sidebar" : "Show sidebar"}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <div className="u-row lens-shell-titlebar-crumbs">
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

      <div className="u-flex-1" data-tauri-drag-region />

      <div className="u-row">
        <WindowButton onClick={onMin} title="Minimize">
          <Minus className="lens-shell-glyph-sm" />
        </WindowButton>
        <WindowButton onClick={onMax} title="Maximize">
          <Square className="lens-shell-glyph-xs" />
        </WindowButton>
        <WindowButton onClick={onClose} title="Close">
          <X className="lens-shell-glyph-sm" />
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
      className="lens-shell-titlebar-chip"
    >
      {children}
    </Button>
  );
}

function Sep() {
  return (
    <span className="lens-shell-titlebar-sep" data-tauri-drag-region>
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
      className="lens-shell-window-button"
    >
      {children}
    </IconButton>
  );
}

function shortenCwd(cwd: string): string {
  const m = cwd.match(/^\/home\/[^/]+|^\/Users\/[^/]+/);
  return m ? cwd.replace(m[0], "~") : cwd;
}
