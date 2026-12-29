import { AppWindow, FileJson2, Menu, Minus, ScrollText, Square, X } from "lucide-react";
import { Fragment, useRef } from "react";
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
import { useLayoutPort } from "@/stores/workbench/layout";
import { notifySurfaceRevealed } from "@/stores/workbench/layout/surfaceReveal";
import { getActiveViewSlotLocks, isLeftRailToggleLocked } from "@/stores/workbench/layout/viewSlotLocks";
import { setRailShellMode } from "@/stores/workbench/railShell";
import { useWindowPort } from "@/stores/workbench/windows";
import { MAIN_WINDOW_ID } from "@/stores/workbench/windows/osWindows";
import { requestPaneActivation } from "@/ui/workbench/routing";
import { fireUserAction } from "@/stores/userActions";
import type { TileNode, WorkbenchLayoutState } from "@/ui/workbench/protocol/tiling";
import { registerTitlebarSlot } from "./titlebarSlots";

function treeHasSurface(node: TileNode | null | undefined, predicate: (surfaceId: string) => boolean): string | null {
  if (!node) return null;
  if (node.type === "leaf") {
    const ids = node.tabSurfaceIds && node.tabSurfaceIds.length > 0 ? node.tabSurfaceIds : [node.surfaceId];
    return ids.find(predicate) ?? null;
  }
  return treeHasSurface(node.children[0], predicate) ?? treeHasSurface(node.children[1], predicate);
}

function findPreservedContextSurfaceId(state: WorkbenchLayoutState | undefined): string | null {
  if (!state?.regions || !state.surfaces) return null;
  const isContext = (id: string) => state.surfaces[id]?.kind === "context";
  for (const regionId of ["right", "bottom", "left"] as const) {
    const region = state.regions[regionId];
    if (!region || region.mode === "open" || !region.previousTree) continue;
    const match = treeHasSurface(region.previousTree, isContext);
    if (match) return match;
  }
  return null;
}

function focusFloatingSurfaceFrame(surfaceId: string): boolean {
  if (typeof document === "undefined") return false;
  const frames = document.querySelectorAll<HTMLElement>("[data-surface-frame][data-surface-id]");
  const target = Array.from(frames).find((frame) => frame.dataset.surfaceId === surfaceId);
  if (!target) return false;
  target.focus({ preventScroll: true });
  return true;
}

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
  const layout = useLayoutPort();
  const toggleRail = (targetOpen: boolean) => {
    if (isLeftRailToggleLocked(getActiveViewSlotLocks(), layout.state)) {
      return;
    }
    if (!targetOpen) {
      // Collapse to the folded rail rather than hiding the rail completely.
      setRailShellMode("spine");
      if (layout.state.regions.left.mode !== "open") {
        layout.restoreRegion("left");
      }
      return;
    }
    // Restoring the rail always lands on the full panel, not a bare spine.
    setRailShellMode("expanded");
    layout.restoreRegion("left");
  };
  const openContextExplorer = () => {
    if (contract.breadcrumbs.primary.action.disabled) return;
    requestPaneActivation("context_explorer");
  };
  const pendingMenuFocusSurfaceIdRef = useRef<string | null>(null);
  const openContextExplorerWindow = () => {
    const item = contract.fileMenu.items.find(
      (entry) => entry.kind === "context-explorer-window",
    );
    if (item && "enabled" in item && !item.enabled) return;
    const before = layout.getState?.() ?? layout.state;
    const hasLiveFloatingContext = before?.floating?.some(
      (overlay) => before.surfaces?.[overlay.ref.surfaceId]?.kind === "context",
    );
    const hasOpenTiledContext = (["main", "right", "bottom"] as const).some((regionId) => {
      const region = before?.regions?.[regionId];
      if (!region || region.mode !== "open" || !region.tree) return false;
      return Boolean(
        treeHasSurface(region.tree, (id) => before?.surfaces?.[id]?.kind === "context"),
      );
    });
    const preservedId =
      !hasLiveFloatingContext && !hasOpenTiledContext
        ? findPreservedContextSurfaceId(before)
        : null;
    let surfaceId: string;
    if (preservedId) {
      layout.floatSurface(preservedId);
      surfaceId = preservedId;
    } else {
      surfaceId = layout.openFloatingSurface({
        kind: "context",
        regionAffinity: "right",
        title: "Context Explorer",
      });
      const afterOpen = layout.getState?.() ?? layout.state;
      if (
        surfaceId &&
        !afterOpen.floating?.some((overlay) => overlay.ref.surfaceId === surfaceId)
      ) {
        layout.floatSurface(surfaceId);
      }
    }
    const after = layout.getState?.() ?? layout.state;
    if (
      surfaceId &&
      after.floating?.some((overlay) => overlay.ref.surfaceId === surfaceId)
    ) {
      pendingMenuFocusSurfaceIdRef.current = surfaceId;
      notifySurfaceRevealed(surfaceId);
    }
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
        <DropdownMenuContent
          align="start"
          className="lens-shell-menu-file"
          onCloseAutoFocus={(event) => {
            const targetSurfaceId = pendingMenuFocusSurfaceIdRef.current;
            pendingMenuFocusSurfaceIdRef.current = null;
            if (!targetSurfaceId) return;
            event.preventDefault();
            if (!focusFloatingSurfaceFrame(targetSurfaceId)) {
              window.requestAnimationFrame(() => {
                focusFloatingSurfaceFrame(targetSurfaceId);
              });
            }
          }}
        >
          <DropdownMenuLabel>File</DropdownMenuLabel>
          {contract.fileMenu.items.map((item) => (
            <Fragment key={item.kind}>
              {item.kind === "rail-toggle" || item.kind === "main-window" ? <DropdownMenuSeparator /> : null}
              {renderFileMenuItem({
                item,
                onContextExplorer: openContextExplorer,
                onContextExplorerWindow: openContextExplorerWindow,
                onLogs: openLogs,
                onMainWindow: () => void window.lensElectron?.focusWindow?.(MAIN_WINDOW_ID),
                onRailToggle: toggleRail,
              })}
            </Fragment>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>

      {/* rail toggle, Back and Forward (portaled from the app header). */}
      <div
        className="lens-shell-titlebar-slot"
        data-titlebar-slot="start"
        ref={(element) => registerTitlebarSlot("start", element)}
      />
      <div className="u-row lens-shell-titlebar-crumbs">
        {contract.breadcrumbs.profile && (
          <Chip onClick={onProfileClick} title="Active profile">
            <span aria-hidden>◆</span>
            <span>{contract.breadcrumbs.profile.label}</span>
          </Chip>
        )}
        {contract.breadcrumbs.profile && <Sep />}
        {/* The surface title can be a long ticket title: one line, cut with
            an ellipsis, never wrapped into a second clipped line. */}
        <Chip
          onClick={onPrimaryClick ?? openContextExplorer}
          title={primaryChipTitle(contract.breadcrumbs.primary)}
          elide
        >
          <span aria-hidden>⌥</span>
          <span className="lens-shell-titlebar-chip-label">{contract.breadcrumbs.primary.label}</span>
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

      {/* the side-panel toggle (portaled from the app header). */}
      <div
        className="lens-shell-titlebar-slot"
        data-titlebar-slot="end"
        ref={(element) => registerTitlebarSlot("end", element)}
      />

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
  onMainWindow,
  onRailToggle,
}: {
  item: TitlebarFileMenuItem;
  onContextExplorer: () => void;
  onContextExplorerWindow: () => void;
  onLogs: () => void;
  onMainWindow: () => void;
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
  if (item.kind === "main-window") {
    return (
      <DropdownMenuItem key={item.kind} onSelect={onMainWindow}>
        <AppWindow className="lens-shell-glyph-md" />
        Main window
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
  elide = false,
  title,
}: {
  children: React.ReactNode;
  onClick?: () => void;
  /** This chip gives up width first and ends in an ellipsis (elides). */
  elide?: boolean;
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
      data-elide={elide ? "true" : undefined}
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
