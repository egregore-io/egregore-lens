import { FloatingWindowLayer, WorkbenchSlot } from "@/ui/workbench/layout";
import {
  setPanelDragActive,
  usePaneActivationEvents,
  usePaneResolver,
  useWorkbenchViewActivationEvents,
} from "@/ui/workbench/routing";
import { useWindowPort } from "@/stores/workbench/windows";
import { cn } from "@/lib/utils";
import { useLayoutMax } from "@/stores/workbench/layout";
import { ResizeHandle } from "@/ui/design/patterns";
import {
  useEffect,
  useMemo,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  activeWorkbenchViewForState,
  viewPaneIds,
  type WorkbenchPane,
  type WorkbenchSlotId,
  type WorkbenchViewDefinition,
} from "@/ui/workbench/protocol";

// LEGACY-COMPAT: slot-array layout renderer.
//
// Structural layout ownership now belongs to the surface tiling multiplexer
// (LayoutPort + TiledWorkbench + the generic TiledRegion renderer). This
// slot-grid renderer is retained ONLY as the rollback / pre-smoke compatibility
// path, selected when the `tiling` flag is off (see TiledWorkbench
// `isTiledWorkbenchEnabled`). It is slated for deletion once the
// 08-validation-matrix browser smoke passes, per 09-removal-ledger.md.

const LEFT_MIN_PX = 96;
const LEFT_CLOSE_PX = 112;
const RIGHT_MIN_PX = 144;
const RIGHT_CLOSE_PX = 176;
const BOTTOM_MIN_PX = 72;
const BOTTOM_CLOSE_PX = 96;
const CENTER_MIN_PX = 320;
const TOP_WORKSPACE_MIN_PX = 240;
const SNAP_MAXIMIZE_RATIO = 0.72;

export function WorkbenchRoot() {
  const windows = useWindowPort();
  const resolvePane = usePaneResolver();
  usePaneActivationEvents();
  useWorkbenchViewActivationEvents();
  const {
    dockOpen,
    maximized,
    panelSizes,
    railOpen,
    setPanelSize,
    setSlotOpen,
    sideOpen,
    toggle,
    toggleDock,
    toggleRail,
    toggleSide,
  } = useLayoutMax();
  const activeView = activeWorkbenchViewForState(windows);
  const leftPolicy = activeView?.slots?.left?.mode ?? "available";
  const rightPolicy = activeView?.slots?.right?.mode ?? "available";
  const bottomPolicy = activeView?.slots?.bottom?.mode ?? "available";
  const showLeft =
    leftPolicy !== "locked-closed" &&
    (leftPolicy === "locked-open" || railOpen) &&
    (!maximized || maximized === "rail");
  const showMain = !maximized || maximized === "center";
  const showRight =
    rightPolicy !== "locked-closed" &&
    (rightPolicy === "locked-open" || sideOpen) &&
    (!maximized || maximized === "side");
  const showBottom =
    bottomPolicy !== "locked-closed" &&
    (bottomPolicy === "locked-open" || dockOpen) &&
    (!maximized || maximized === "dock");
  const leftPanes = useMemo(
    () => panesForSlot(windows.slots.left, activeView, "left"),
    [activeView, windows.slots.left],
  );
  const mainPanes = useMemo(
    () => panesForSlot(windows.slots.main, activeView, "main"),
    [activeView, windows.slots.main],
  );
  const rightPanes = useMemo(
    () => panesForSlot(windows.slots.right, activeView, "right"),
    [activeView, windows.slots.right],
  );
  const bottomPanes = useMemo(
    () => panesForSlot(windows.slots.bottom, activeView, "bottom"),
    [activeView, windows.slots.bottom],
  );
  const maximizedSlot =
    maximized === "rail"
      ? "left"
      : maximized === "side"
        ? "right"
        : maximized === "dock"
          ? "bottom"
          : maximized === "center"
            ? "main"
            : null;
  const bottomDrawerOpen = showBottom && maximizedSlot !== "bottom";
  const layoutStyle = {
    "--lens-workbench-bottom-safe-area": bottomDrawerOpen
      ? `${panelSizes.bottomHeightPx}px`
      : "0px",
    "--lens-workbench-bottom-left-offset": showLeft
      ? `${panelSizes.leftWidthPx}px`
      : "0px",
    "--lens-workbench-left-width": `${panelSizes.leftWidthPx}px`,
    "--lens-workbench-right-width": `${panelSizes.rightWidthPx}px`,
    "--lens-workbench-bottom-height": `${panelSizes.bottomHeightPx}px`,
    gridTemplateColumns: `${showLeft ? "minmax(0,var(--lens-workbench-left-width))" : "0px"} minmax(0,1fr) ${
      showRight ? "minmax(0,var(--lens-workbench-right-width))" : "0px"
    }`,
    gridTemplateRows: "minmax(0,1fr)",
  } as CSSProperties;

  useEffect(() => {
    const root = document.documentElement;
    root.style.setProperty(
      "--rail-panel-width-px",
      `${panelSizes.leftWidthPx}px`,
    );
    root.style.setProperty(
      "--side-panel-width-px",
      `${panelSizes.rightWidthPx}px`,
    );
  }, [panelSizes.leftWidthPx, panelSizes.rightWidthPx]);

  useEffect(() => {
    if (!activeView) return;
    if (leftPolicy === "locked-open" && !railOpen) setSlotOpen("left", true);
    if (leftPolicy === "locked-closed" && railOpen) setSlotOpen("left", false);
    if (rightPolicy === "locked-open" && !sideOpen) setSlotOpen("right", true);
    if (rightPolicy === "locked-closed" && sideOpen) setSlotOpen("right", false);
    if (bottomPolicy === "locked-open" && !dockOpen) setSlotOpen("bottom", true);
    if (bottomPolicy === "locked-closed" && dockOpen) setSlotOpen("bottom", false);
  }, [
    activeView,
    bottomPolicy,
    dockOpen,
    leftPolicy,
    railOpen,
    rightPolicy,
    setSlotOpen,
    sideOpen,
  ]);

  return (
    <div
      className="relative grid h-full min-h-0 overflow-hidden"
      style={layoutStyle}
    >
      <div
        className={cn(
          "lens-workbench-section col-start-1 row-start-1 min-h-0 min-w-0",
          !showLeft && "hidden",
          maximizedSlot === "left" &&
            "col-span-3 col-start-1 row-span-2 row-start-1",
        )}
        data-lens-slot="rail"
      >
        <WorkbenchSlot
          activePaneId={windows.activePaneId}
          maximized={maximizedSlot === "left"}
          onClosePane={windows.closePane}
          onFocusPane={windows.focusPane}
          panes={leftPanes}
          resolvePane={resolvePane}
          slot="left"
        />
      </div>
      {showLeft && showMain && maximized == null ? (
        <ResizeHandle
          aria-label="Resize left panel"
          className="lens-workbench-resize-handle lens-workbench-resize-handle-vertical lens-workbench-resize-handle-left"
          onPointerDown={(event) =>
            startWorkbenchResize({
              event,
              initialSizePx: panelSizes.leftWidthPx,
              maxPx: maxHorizontalPanelSize({
                opposingPanelSizePx: showRight ? panelSizes.rightWidthPx : 0,
                rootWidthPx: window.innerWidth,
              }),
              minPx: LEFT_MIN_PX,
              onClose: toggleRail,
              onMaximize: () => toggle("rail"),
              orientation: "vertical",
              panelSlot: "left",
              commitSizePx: (sizePx) => setPanelSize("left", sizePx),
              side: "start",
              snapClosePx: LEFT_CLOSE_PX,
            })
          }
          role="separator"
          tabIndex={0}
        />
      ) : null}
      <div
        className={cn(
          "lens-workbench-section col-start-2 row-start-1 min-h-0 min-w-0",
          "lens-workbench-bottom-safe-area",
          !showMain && "hidden",
          maximizedSlot === "main" &&
            "col-span-3 col-start-1 row-span-2 row-start-1",
        )}
      >
        <WorkbenchSlot
          activePaneId={windows.activePaneId}
          maximized={maximizedSlot === "main"}
          onClosePane={windows.closePane}
          onFocusPane={windows.focusPane}
          panes={mainPanes}
          resolvePane={resolvePane}
          slot="main"
        />
      </div>
      <div
        className={cn(
          "lens-workbench-section col-start-3 row-start-1 min-h-0 min-w-0",
          "lens-workbench-bottom-safe-area",
          !showRight && "hidden",
          maximizedSlot === "right" &&
            (showLeft
              ? "col-span-2 col-start-2 row-span-2 row-start-1"
              : "col-span-3 col-start-1 row-span-2 row-start-1"),
        )}
        data-lens-slot="side"
      >
        <WorkbenchSlot
          activePaneId={windows.activePaneId}
          maximized={maximizedSlot === "right"}
          onClosePane={windows.closePane}
          onCloseSlot={toggleSide}
          onFocusPane={windows.focusPane}
          onRestoreMaximized={() => toggle("side")}
          panes={rightPanes}
          resolvePane={resolvePane}
          slot="right"
        />
      </div>
      {showRight && showMain && maximized == null ? (
        <ResizeHandle
          aria-label="Resize right panel"
          className="lens-workbench-resize-handle lens-workbench-resize-handle-vertical lens-workbench-resize-handle-right"
          onPointerDown={(event) =>
            startWorkbenchResize({
              event,
              initialSizePx: panelSizes.rightWidthPx,
              maxPx: maxHorizontalPanelSize({
                opposingPanelSizePx: showLeft ? panelSizes.leftWidthPx : 0,
                rootWidthPx: window.innerWidth,
              }),
              minPx: RIGHT_MIN_PX,
              onClose: toggleSide,
              onMaximize: () => toggle("side"),
              orientation: "vertical",
              panelSlot: "right",
              commitSizePx: (sizePx) => setPanelSize("right", sizePx),
              side: "end",
              snapClosePx: RIGHT_CLOSE_PX,
            })
          }
          role="separator"
          tabIndex={0}
        />
      ) : null}
      <div
        className={cn(
          "lens-workbench-section min-h-0 min-w-0 border-t border-border/70",
          maximizedSlot !== "bottom" && "lens-workbench-bottom-drawer",
          !showBottom && "hidden",
          maximizedSlot === "bottom" &&
            "col-span-3 col-start-1 row-span-2 row-start-1",
        )}
        data-lens-slot="dock"
      >
        <WorkbenchSlot
          activePaneId={windows.activePaneId}
          maximized={maximizedSlot === "bottom"}
          onClosePane={windows.closePane}
          onCloseSlot={toggleDock}
          onFocusPane={windows.focusPane}
          panes={bottomPanes}
          resolvePane={resolvePane}
          slot="bottom"
        />
      </div>
      {showBottom && showMain && maximized == null ? (
        <ResizeHandle
          aria-label="Resize bottom dock"
          className="lens-workbench-resize-handle lens-workbench-resize-handle-horizontal lens-workbench-resize-handle-bottom"
          onPointerDown={(event) =>
            startWorkbenchResize({
              event,
              initialSizePx: panelSizes.bottomHeightPx,
              maxPx: Math.max(
                BOTTOM_MIN_PX,
                window.innerHeight - TOP_WORKSPACE_MIN_PX,
              ),
              minPx: BOTTOM_MIN_PX,
              onClose: toggleDock,
              onMaximize: () => toggle("dock"),
              orientation: "horizontal",
              panelSlot: "bottom",
              commitSizePx: (sizePx) => setPanelSize("bottom", sizePx),
              side: "end",
              snapClosePx: BOTTOM_CLOSE_PX,
            })
          }
          role="separator"
          tabIndex={0}
        />
      ) : null}
      <FloatingWindowLayer
        floatingPanes={windows.floatingPanes}
        floatingWindows={windows.floatingWindows}
        onCloseWindow={windows.closeFloatingWindow}
        onDockWindow={(windowId, slot) =>
          windows.dockFloatingWindow(windowId, slot)
        }
        onFocusWindow={windows.focusFloatingWindow}
        onMaximizeWindow={windows.maximizeFloatingWindow}
        onMinimizeWindow={windows.minimizeFloatingWindow}
        onMoveWindow={windows.moveFloatingWindow}
        resolvePane={resolvePane}
      />
    </div>
  );
}

function panesForSlot(
  panes: WorkbenchPane[],
  activeView: WorkbenchViewDefinition | null,
  slot: WorkbenchSlotId,
): WorkbenchPane[] {
  if (!activeView?.exclusiveSlots?.includes(slot)) return panes;
  const ids = viewPaneIds(activeView);
  return panes.filter((pane) => ids.has(pane.id));
}

function startWorkbenchResize({
  commitSizePx,
  event,
  initialSizePx,
  maxPx,
  minPx,
  onClose,
  onMaximize,
  orientation,
  panelSlot,
  side,
  snapClosePx,
}: {
  commitSizePx: (sizePx: number) => void;
  event: ReactPointerEvent<HTMLElement>;
  initialSizePx: number;
  maxPx: number;
  minPx: number;
  onClose: () => void;
  onMaximize: () => void;
  orientation: "horizontal" | "vertical";
  panelSlot: "bottom" | "left" | "right";
  side: "end" | "start";
  snapClosePx: number;
}) {
  if (event.button !== 0) return;
  event.preventDefault();

  const handle = event.currentTarget;
  const pointerId = event.pointerId;
  try {
    handle.setPointerCapture?.(pointerId);
  } catch {
    // Keep the window-level fallback listeners active.
  }

  const root = handle.parentElement;
  const rootBounds =
    root?.getBoundingClientRect() ??
    document.documentElement.getBoundingClientRect();
  const startClient = orientation === "vertical" ? event.clientX : event.clientY;
  const axisSize =
    orientation === "vertical" ? rootBounds.width : rootBounds.height;
  const snapMaximizePx = axisSize * SNAP_MAXIMIZE_RATIO;
  let latestSize = initialSizePx;
  let pendingSize: number | null = null;
  let rafId: number | null = null;
  let dragging = true;
  setPanelDragActive(true, orientation);

  const flushPendingSize = () => {
    if (pendingSize == null) return;
    latestSize = pendingSize;
    writePanelSize(root, panelSlot, pendingSize);
    pendingSize = null;
  };

  const scheduleSize = (sizePx: number) => {
    pendingSize = Math.round(sizePx);
    if (rafId != null) return;
    rafId = window.requestAnimationFrame(() => {
      rafId = null;
      flushPendingSize();
    });
  };

  const sizeForClient = (client: number) => {
    const delta = client - startClient;
    const signedDelta = side === "start" ? delta : -delta;
    return clamp(initialSizePx + signedDelta, minPx, maxPx);
  };

  const finish = (finishEvent?: PointerEvent | FocusEvent) => {
    if (!dragging) return;
    dragging = false;
    if (rafId != null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (
      finishEvent &&
      "clientX" in finishEvent &&
      typeof finishEvent.clientX === "number"
    ) {
      latestSize = Math.round(
        sizeForClient(
          orientation === "vertical" ? finishEvent.clientX : finishEvent.clientY,
        ),
      );
      writePanelSize(root, panelSlot, latestSize);
    } else {
      flushPendingSize();
    }

    if (latestSize >= snapMaximizePx) {
      commitSizePx(latestSize);
      onMaximize();
    } else if (latestSize <= snapClosePx) {
      writePanelSize(root, panelSlot, initialSizePx);
      onClose();
    } else {
      commitSizePx(latestSize);
    }
    cleanup();
  };

  const handleMove = (moveEvent: PointerEvent) => {
    if (!dragging) return;
    if (moveEvent.buttons === 0) {
      finish(moveEvent);
      return;
    }
    const currentClient =
      orientation === "vertical" ? moveEvent.clientX : moveEvent.clientY;
    latestSize = Math.round(sizeForClient(currentClient));
    scheduleSize(latestSize);
  };

  const cleanup = () => {
    setPanelDragActive(false, orientation);
    try {
      if (handle.hasPointerCapture?.(pointerId)) {
        handle.releasePointerCapture(pointerId);
      }
    } catch {
      // Capture can already be gone.
    }
    handle.removeEventListener("lostpointercapture", handleLostPointerCapture);
    window.removeEventListener("pointermove", handleMove);
    window.removeEventListener("pointerup", finish);
    window.removeEventListener("pointercancel", finish);
    window.removeEventListener("mouseup", finish);
    window.removeEventListener("blur", finish);
  };

  const handleLostPointerCapture = () => finish();

  handle.addEventListener("lostpointercapture", handleLostPointerCapture);
  window.addEventListener("pointermove", handleMove);
  window.addEventListener("pointerup", finish, { once: true });
  window.addEventListener("pointercancel", finish, { once: true });
  window.addEventListener("mouseup", finish, { once: true });
  window.addEventListener("blur", finish, { once: true });
}

function writePanelSize(
  root: HTMLElement | null,
  panelSlot: "bottom" | "left" | "right",
  sizePx: number,
) {
  const value = `${Math.round(sizePx)}px`;
  if (panelSlot === "left") {
    root?.style.setProperty("--lens-workbench-left-width", value);
    root?.style.setProperty("--lens-workbench-bottom-left-offset", value);
    document.documentElement.style.setProperty("--rail-panel-width-px", value);
  } else if (panelSlot === "right") {
    root?.style.setProperty("--lens-workbench-right-width", value);
    document.documentElement.style.setProperty("--side-panel-width-px", value);
  } else {
    root?.style.setProperty("--lens-workbench-bottom-height", value);
  }
}

function maxHorizontalPanelSize({
  opposingPanelSizePx,
  rootWidthPx,
}: {
  opposingPanelSizePx: number;
  rootWidthPx: number;
}) {
  return Math.max(
    Math.max(LEFT_MIN_PX, RIGHT_MIN_PX),
    rootWidthPx - opposingPanelSizePx - CENTER_MIN_PX,
  );
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
}
