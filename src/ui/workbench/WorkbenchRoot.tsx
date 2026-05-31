import { FloatingWindowLayer, WorkbenchSlot } from "@/ui/workbench/layout";
import { usePaneActivationEvents, usePaneResolver } from "@/ui/workbench/routing";
import { useWindowPort } from "@/stores/workbench/windows";
import { cn } from "@/lib/utils";
import { useLayoutMax } from "@/stores/workbench/layout";

export function WorkbenchRoot() {
  const windows = useWindowPort();
  const resolvePane = usePaneResolver();
  usePaneActivationEvents();
  const { dockOpen, maximized, railOpen, sideOpen } = useLayoutMax();
  const showLeft = railOpen && (!maximized || maximized === "rail");
  const showMain = !maximized || maximized === "center";
  const showRight = sideOpen && (!maximized || maximized === "side");
  const showBottom = dockOpen && (!maximized || maximized === "dock");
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

  return (
    <div
      className="grid h-full min-h-0 overflow-hidden"
      style={{
        gridTemplateColumns: `${showLeft ? "minmax(0,14rem)" : "0px"} minmax(0,1fr) ${
          showRight ? "minmax(0,28rem)" : "0px"
        }`,
        gridTemplateRows: `minmax(0,1fr) ${showBottom ? "minmax(0,12rem)" : "0px"}`,
      }}
    >
      <div
        className={cn(
          "min-h-0 min-w-0 border-r border-border/70",
          !showLeft && "hidden",
          maximizedSlot === "left" && "col-span-3 row-span-2",
        )}
      >
        <WorkbenchSlot
          activePaneId={windows.activePaneId}
          onClosePane={windows.closePane}
          onFocusPane={windows.focusPane}
          onFloatPane={windows.floatPane}
          panes={windows.slots.left}
          resolvePane={resolvePane}
          slot="left"
        />
      </div>
      <div
        className={cn(
          "min-h-0 min-w-0",
          !showMain && "hidden",
          maximizedSlot === "main" && "col-span-3 row-span-2",
        )}
      >
        <WorkbenchSlot
          activePaneId={windows.activePaneId}
          onClosePane={windows.closePane}
          onFocusPane={windows.focusPane}
          onFloatPane={windows.floatPane}
          panes={windows.slots.main}
          resolvePane={resolvePane}
          slot="main"
        />
      </div>
      <div
        className={cn(
          "min-h-0 min-w-0 border-l border-border/70",
          !showRight && "hidden",
          maximizedSlot === "right" &&
            "col-span-3 col-start-1 row-span-2 row-start-1",
        )}
      >
        <WorkbenchSlot
          activePaneId={windows.activePaneId}
          onClosePane={windows.closePane}
          onFocusPane={windows.focusPane}
          onFloatPane={windows.floatPane}
          panes={windows.slots.right}
          resolvePane={resolvePane}
          slot="right"
        />
      </div>
      <div
        className={cn(
          "col-span-2 col-start-2 min-h-0 min-w-0 border-t border-border/70",
          !showBottom && "hidden",
          maximizedSlot === "bottom" &&
            "col-span-3 col-start-1 row-span-2 row-start-1",
        )}
      >
        <WorkbenchSlot
          activePaneId={windows.activePaneId}
          onClosePane={windows.closePane}
          onFocusPane={windows.focusPane}
          onFloatPane={windows.floatPane}
          panes={windows.slots.bottom}
          resolvePane={resolvePane}
          slot="bottom"
        />
      </div>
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
