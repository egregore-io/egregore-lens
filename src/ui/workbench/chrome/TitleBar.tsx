import { FileJson2, Menu, Minus, ScrollText, Square, X } from "lucide-react";
import { Fragment } from "react";
import type {
  TitlebarContract,
  TitlebarFileMenuItem,
} from "@/ui/workbench/contracts/buildTitlebarContract";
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
import { getActiveViewSlotLocks, isLeftRailToggleLocked } from "@/stores/workbench/layout/viewSlotLocks";
import { setRailShellMode } from "@/stores/workbench/railShell";
import { useWindowPort } from "@/stores/workbench/windows";
import { requestPaneActivation } from "@/ui/workbench/routing";
import { fireUserAction } from "@/stores/userActions";

// Custom title bar — replaces the default OS chrome (decorations:false in
// tauri.conf.json) with a Starship-shaped breadcrumb + native-style window
// controls. Drag region covers the whole row except interactive elements.
//
// Back/forward navigation lives at the head of the left rail (ProjectsRail);
// the leading title-bar burger is the app/File menu, not a panel toggle.

export interface TitleBarProps {
  contract: TitlebarContract;
  onProfileClick?: () => void;
  onPrimaryClick?: () => void;
  onCwdClick?: () => void;
}

export function TitleBar({
  contract,
  onProfileClick,
  onPrimaryClick,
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
  const toggleRail = (targetOpen: boolean) => {
    if (isLeftRailToggleLocked(getActiveViewSlotLocks(), layout.state)) {
      return;
    }
    if (!targetOpen) {
      // Collapse to the 46px icon spine rather than hiding the rail completely.
      setRailShellMode("spine");
      if (layout.state.regions.left.mode !== "open") {
        layout.restoreRegion("left");
        setSlotOpen("left", true);
      }
      return;
    }
    // Restoring the rail always lands on the full panel, not a bare spine.
    setRailShellMode("expanded");
    layout.restoreRegion("left");
    setSlotOpen("left", true);
  };
  const openContextExplorer = () => {
    if (contract.breadcrumbs.primary.action.disabled) return;
    requestPaneActivation("context_explorer");
  };
  const openContextExplorerWindow = () => {
    const item = contract.fileMenu.items.find(
      (entry) => entry.kind === "context-explorer-window",
    );
    if (item && "enabled" in item && !item.enabled) return;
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
      data-seamless={contract.dragRegion.seamless ? "true" : "false"}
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
          {contract.fileMenu.items.map((item) => (
            <Fragment key={item.kind}>
              {item.kind === "rail-toggle" ? <DropdownMenuSeparator /> : null}
              {renderFileMenuItem({
                item,
                onContextExplorer: openContextExplorer,
                onContextExplorerWindow: openContextExplorerWindow,
                onLogs: openLogs,
                onRailToggle: toggleRail,
              })}
            </Fragment>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>

      <div className="u-row lens-shell-titlebar-crumbs">
        {contract.breadcrumbs.profile && (
          <Chip onClick={onProfileClick} title="Active profile">
            <span aria-hidden>◆</span>
            <span>{contract.breadcrumbs.profile.label}</span>
          </Chip>
        )}
        {contract.breadcrumbs.profile && <Sep />}
        <Chip
          onClick={onPrimaryClick ?? openContextExplorer}
          title={primaryChipTitle(contract.breadcrumbs.primary)}
        >
          <span aria-hidden>⌥</span>
          <span>{contract.breadcrumbs.primary.label}</span>
        </Chip>
        {contract.breadcrumbs.cwd && (
          <>
            <Sep />
            <Chip onClick={onCwdClick} title={contract.breadcrumbs.cwd.title}>
              <span>{contract.breadcrumbs.cwd.label}</span>
            </Chip>
          </>
        )}
      </div>

      <div className="u-flex-1" data-tauri-drag-region />

      <div className="u-row">
        {contract.windowControls.map((control) => {
          if (control === "minimize") {
            return (
              <WindowButton key={control} onClick={onMin} title="Minimize">
                <Minus className="lens-shell-glyph-sm" />
              </WindowButton>
            );
          }
          if (control === "maximize") {
            return (
              <WindowButton key={control} onClick={onMax} title="Maximize">
                <Square className="lens-shell-glyph-xs" />
              </WindowButton>
            );
          }
          return (
            <WindowButton key={control} onClick={onClose} title="Close">
              <X className="lens-shell-glyph-sm" />
            </WindowButton>
          );
        })}
      </div>
    </div>
  );
}

function renderFileMenuItem({
  item,
  onContextExplorer,
  onContextExplorerWindow,
  onLogs,
  onRailToggle,
}: {
  item: TitlebarFileMenuItem;
  onContextExplorer: () => void;
  onContextExplorerWindow: () => void;
  onLogs: () => void;
  onRailToggle: (targetOpen: boolean) => void;
}) {
  if (item.kind === "context-explorer") {
    return (
      <DropdownMenuItem
        key={item.kind}
        disabled={!item.enabled}
        onSelect={onContextExplorer}
      >
        <FileJson2 className="lens-shell-glyph-md" />
        Context Explorer
      </DropdownMenuItem>
    );
  }
  if (item.kind === "context-explorer-window") {
    return (
      <DropdownMenuItem
        key={item.kind}
        disabled={!item.enabled}
        onSelect={onContextExplorerWindow}
      >
        <FileJson2 className="lens-shell-glyph-md" />
        Context Explorer Window
      </DropdownMenuItem>
    );
  }
  if (item.kind === "logs") {
    return (
      <DropdownMenuItem key={item.kind} onSelect={onLogs}>
        <ScrollText className="lens-shell-glyph-md" />
        Logs
      </DropdownMenuItem>
    );
  }
  return (
    <DropdownMenuItem
      key={item.kind}
      disabled={item.disabled}
      onSelect={() => onRailToggle(item.targetOpen)}
    >
      {item.label}
    </DropdownMenuItem>
  );
}

function primaryChipTitle(
  primary: TitlebarContract["breadcrumbs"]["primary"],
): string {
  if (primary.action.disabled) {
    return "Context Explorer is unavailable on marketplace pages";
  }
  if (primary.kind === "session" && primary.cycle != null) {
    return `Context cycle ${primary.cycle} - open Context Explorer`;
  }
  return "Open Context Explorer";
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
