import { createContext, useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@/components/ui/tabs";
import {
  Maximize2,
  Minimize2,
  PanelRight,
  PanelLeft,
  PanelBottom,
  PanelTop,
  X,
} from "lucide-react";
import type { TabsNode, SlotKind } from "@/lib/layout";
import { getSurface } from "@/lib/surfaces";
import {
  isContextExplorerDetached,
  subscribeContextExplorerDock,
} from "@/surfaces/context/contextExplorerDock";
import { openContextExplorerWindow } from "@/surfaces/context/contextExplorerWindow";
import { useLayoutMax } from "./LayoutMaxContext";
import { useHeaderPortal } from "./HeaderPortal";
import { useAppPage } from "./AppPageContext";

// SlotFrame renders the chrome around a tab-group leaf. Single-surface
// leaves drop the tab strip entirely; multi-surface leaves render
// pill-style triggers + right-side action buttons (popout + collapse the
// slot). Surfaces consume a SlotContext to imperatively switch tabs (e.g.
// Review's "open file explorer" button calls `slot.setActive('file_manager')`).

interface SlotContextValue {
  slot: SlotKind;
  active: string;
  setActive: (id: string) => void;
}

const SlotContext = createContext<SlotContextValue | null>(null);

export function useSlot(): SlotContextValue {
  const ctx = useContext(SlotContext);
  if (!ctx) throw new Error("useSlot must be used inside a SlotFrame");
  return ctx;
}

export function SlotFrame({ node }: { node: TabsNode }) {
  const [contextExplorerDetached, setContextExplorerDetachedState] = useState(
    isContextExplorerDetached,
  );
  const [revealedTransientSurfaces, setRevealedTransientSurfaces] = useState<
    Set<string>
  >(() => new Set());
  const [closedSurfaces, setClosedSurfaces] = useState<Set<string>>(
    () => new Set(),
  );
  const { maximized, toggle, toggleRail, toggleDock, toggleSide, sideOpen } =
    useLayoutMax();
  const { sideTabsTarget } = useHeaderPortal();
  const { activeIntent, activePage } = useAppPage();
  const actionBoardSideOnly =
    node.slot === "side" &&
    activePage === "extension-surface" &&
    activeIntent?.kind === "extension-surface" &&
    activeIntent.extensionId === "lens.action-board" &&
    activeIntent.surfaceId === "action-board";
  const candidateSurfaces = actionBoardSideOnly
    ? ["action_board_detail"]
    : node.surfaces;
  const baseSurfaces = candidateSurfaces.filter(
    (id) => id !== "context_explorer" || !contextExplorerDetached,
  );
  const initiallyVisibleSurfaces = baseSurfaces.filter(
    (id) => !isTransientSideSurface(node.slot, id),
  );
  const initial =
    node.active && initiallyVisibleSurfaces.includes(node.active)
      ? node.active
      : initiallyVisibleSurfaces[0];
  const [active, setActive] = useState(initial ?? "");
  const visibleSurfaces = baseSurfaces.filter(
    (id) =>
      !closedSurfaces.has(id) &&
      (!isTransientSideSurface(node.slot, id) ||
        revealedTransientSurfaces.has(id) ||
        active === id),
  );
  const detachDragRef = useRef<{
    surfaceId: string;
    screenX: number;
    screenY: number;
  } | null>(null);
  const isMaximized = maximized === node.slot;
  const collapseHandler = (slot: SlotKind): (() => void) | undefined => {
    switch (slot) {
      case "rail":
        return toggleRail;
      case "dock":
        return toggleDock;
      case "side":
        return toggleSide;
      default:
        return undefined;
    }
  };

  useEffect(
    () => subscribeContextExplorerDock(setContextExplorerDetachedState),
    [],
  );

  useEffect(() => {
    if (visibleSurfaces.length === 0) return;
    if (!visibleSurfaces.includes(active)) {
      setActive(visibleSurfaces[0]);
    }
  }, [active, visibleSurfaces]);

  const ctx: SlotContextValue = {
    slot: node.slot,
    active: active || visibleSurfaces[0] || "",
    setActive,
  };

  const openDetachedSurface = async (surfaceId: string) => {
    if (surfaceId !== "context_explorer") return;
    await openContextExplorerWindow();
  };

  const beginDetachDrag = (surfaceId: string, event: React.DragEvent) => {
    if (surfaceId !== "context_explorer") return;
    detachDragRef.current = {
      surfaceId,
      screenX: event.screenX,
      screenY: event.screenY,
    };
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", `lens:surface:${surfaceId}`);
  };

  const finishDetachDrag = (surfaceId: string, event: React.DragEvent) => {
    const start = detachDragRef.current;
    detachDragRef.current = null;
    if (!start || start.surfaceId !== surfaceId) return;
    const dx = event.screenX - start.screenX;
    const dy = event.screenY - start.screenY;
    if (Math.hypot(dx, dy) >= 96) void openDetachedSurface(surfaceId);
  };

  const closeSurface = (surfaceId: string) => {
    const nextVisible = visibleSurfaces.filter((id) => id !== surfaceId);

    if (node.slot === "side" && nextVisible.length === 0) {
      if (active !== surfaceId) setActive(surfaceId);
      if (sideOpen) toggleSide();
      return;
    }

    setClosedSurfaces((prev) => {
      if (prev.has(surfaceId)) return prev;
      const next = new Set(prev);
      next.add(surfaceId);
      return next;
    });

    if (isTransientSideSurface(node.slot, surfaceId)) {
      setRevealedTransientSurfaces((prev) => {
        if (!prev.has(surfaceId)) return prev;
        const next = new Set(prev);
        next.delete(surfaceId);
        return next;
      });
    }

    if (active === surfaceId) {
      setActive(nextVisible[0] ?? "");
    }

  };

  useEffect(() => {
    const activate = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const surfaceId = event.detail?.surfaceId;
      if (typeof surfaceId !== "string") return;
      if (!baseSurfaces.includes(surfaceId)) return;
      if (node.slot === "side" && !sideOpen) {
        toggleSide();
      }
      setClosedSurfaces((prev) => {
        if (!prev.has(surfaceId)) return prev;
        const next = new Set(prev);
        next.delete(surfaceId);
        return next;
      });
      if (isTransientSideSurface(node.slot, surfaceId)) {
        if (event.detail?.reveal !== true && !revealedTransientSurfaces.has(surfaceId)) {
          return;
        }
        setRevealedTransientSurfaces((prev) => {
          if (prev.has(surfaceId)) return prev;
          const next = new Set(prev);
          next.add(surfaceId);
          return next;
        });
      }
      setActive(surfaceId);
    };
    window.addEventListener("lens:activate-surface", activate);
    return () => window.removeEventListener("lens:activate-surface", activate);
  }, [baseSurfaces, node.slot, revealedTransientSurfaces, sideOpen, toggleSide]);

  useEffect(() => {
    const hide = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const surfaceId = event.detail?.surfaceId;
      if (typeof surfaceId !== "string") return;
      if (!isTransientSideSurface(node.slot, surfaceId)) return;
      setRevealedTransientSurfaces((prev) => {
        if (!prev.has(surfaceId)) return prev;
        const next = new Set(prev);
        next.delete(surfaceId);
        return next;
      });
      if (active === surfaceId) {
        const fallback =
          typeof event.detail?.fallback === "string" &&
          baseSurfaces.includes(event.detail.fallback)
            ? event.detail.fallback
            : baseSurfaces.find((id) => !isTransientSideSurface(node.slot, id));
        if (fallback) setActive(fallback);
      }
    };
    window.addEventListener("lens:hide-surface", hide);
    return () => window.removeEventListener("lens:hide-surface", hide);
  }, [active, baseSurfaces, node.slot]);

  if (visibleSurfaces.length === 0) return null;

  if (actionBoardSideOnly && visibleSurfaces.length === 1) {
    const id = visibleSurfaces[0];
    return (
      <SlotContext.Provider
        value={{ slot: node.slot, active: id, setActive: () => {} }}
      >
        <div className="lens-header-offset h-full w-full">
          <SurfaceMount surfaceId={id} slot={node.slot} />
        </div>
      </SlotContext.Provider>
    );
  }

  if (visibleSurfaces.length === 1 && node.slot !== "side") {
    const id = visibleSurfaces[0];
    // Single-surface slots own their own chrome (minimize/restore live in
    // the surface's header — see ShellSurface). Wrapping with extra UI
    // would overlap whatever the surface paints.
    return (
      <SlotContext.Provider
        value={{ slot: node.slot, active: id, setActive: () => {} }}
      >
        <SurfaceMount surfaceId={id} slot={node.slot} />
      </SlotContext.Provider>
    );
  }

  const isPortaledSideTabs = node.slot === "side" && sideTabsTarget != null;
  const hidePanelTogglesForAppPage =
    activePage != null && (node.slot === "side" || node.slot === "dock");
  const tabsChrome = (
    <TabsList
      className={
        isPortaledSideTabs
          ? "flex h-full w-full shrink-0 items-center gap-1 rounded-none border-0 bg-transparent px-0 py-0"
          : "flex h-8 w-full shrink-0 items-center gap-0.5 rounded-none border-0 bg-transparent px-1.5 pt-1 pb-1"
      }
    >
      {visibleSurfaces.map((id) => {
        const def = getSurface(id);
        const Icon = def?.Icon;
        const canDetach = id === "context_explorer";
        const selected = ctx.active === id;
        const tabGroupClass = `inline-flex h-6 w-auto flex-none items-center overflow-hidden rounded-md border text-[11px] leading-none ${
          selected
            ? "border-border bg-secondary text-foreground shadow-none"
            : "border-transparent text-muted-foreground hover:bg-accent hover:text-foreground"
        }`;
        const triggerClass =
          "inline-flex h-6 w-auto flex-none items-center gap-1 border-0 bg-transparent px-1.5 text-[11px] leading-none text-inherit shadow-none hover:text-inherit data-[state=active]:bg-transparent data-[state=active]:text-inherit data-[state=active]:shadow-none";
        return (
          <span key={id} className={tabGroupClass}>
            <TabsTrigger
              value={id}
              draggable={canDetach}
              onDragStart={(event) => beginDetachDrag(id, event)}
              onDragEnd={(event) => finishDetachDrag(id, event)}
              title={canDetach ? "Drag out to open in a separate window" : undefined}
              className={`${triggerClass}${
                canDetach ? " cursor-grab active:cursor-grabbing" : ""
              }`}
            >
              {Icon && <Icon className="size-3" />}
              <span>{def?.title ?? id}</span>
            </TabsTrigger>
            <button
              type="button"
              title={`Close ${def?.title ?? id}`}
              aria-label={`Close ${def?.title ?? id}`}
              onClick={(event) => {
                event.stopPropagation();
                closeSurface(id);
              }}
              className="flex h-6 w-5 shrink-0 items-center justify-center text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <X className="size-3" />
            </button>
          </span>
        );
      })}

      <span className="flex-1" />

      {!isPortaledSideTabs && !hidePanelTogglesForAppPage && (
        <>
          <ChromeIcon
            title={isMaximized ? "Restore" : "Maximize"}
            onClick={() => toggle(node.slot)}
          >
            {isMaximized ? (
              <Minimize2 className="size-3.5" />
            ) : (
              <Maximize2 className="size-3.5" />
            )}
          </ChromeIcon>
          <ChromeIcon
            title={collapseLabel(node.slot)}
            onClick={collapseHandler(node.slot)}
          >
            <CollapseIcon slot={node.slot} />
          </ChromeIcon>
        </>
      )}
    </TabsList>
  );
  const portaledTabsChrome =
    isPortaledSideTabs
      ? createPortal(tabsChrome, sideTabsTarget)
      : null;

  return (
    <SlotContext.Provider value={ctx}>
      <Tabs
        value={ctx.active}
        onValueChange={setActive}
        className="lens-header-offset flex h-full w-full flex-col"
      >
        {portaledTabsChrome ?? tabsChrome}

        {visibleSurfaces.map((id) => (
          <TabsContent
            key={id}
            value={id}
            className="m-0 min-h-0 flex-1 data-[state=inactive]:hidden"
          >
            <SurfaceMount
              surfaceId={id}
              slot={node.slot}
              active={ctx.active === id}
            />
          </TabsContent>
        ))}
      </Tabs>
    </SlotContext.Provider>
  );
}

function SurfaceMount({
  surfaceId,
  slot,
  active = true,
}: {
  surfaceId: string;
  slot: SlotKind;
  active?: boolean;
}) {
  const def = getSurface(surfaceId);
  if (!def) {
    return (
      <div className="flex h-full w-full items-center justify-center bg-card text-xs text-muted-foreground">
        Unknown surface: {surfaceId}
      </div>
    );
  }
  const { Render } = def;
  return <Render surfaceId={surfaceId} slot={slot} active={active} />;
}

function isTransientSideSurface(slot: SlotKind, surfaceId: string): boolean {
  return (
    slot === "side" &&
    (surfaceId === "internal_notes" || surfaceId === "action_board_detail")
  );
}

function ChromeIcon({
  children,
  title,
  onClick,
}: {
  children: React.ReactNode;
  title: string;
  onClick?: () => void;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      onClick={onClick}
      className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
    >
      {children}
    </button>
  );
}

function CollapseIcon({ slot }: { slot: SlotKind }) {
  switch (slot) {
    case "side":
      return <PanelRight className="size-3.5" />;
    case "rail":
      return <PanelLeft className="size-3.5" />;
    case "dock":
      return <PanelBottom className="size-3.5" />;
    default:
      return <PanelTop className="size-3.5" />;
  }
}

function collapseLabel(slot: SlotKind): string {
  switch (slot) {
    case "side":
      return "Toggle side panel";
    case "rail":
      return "Toggle sidebar";
    case "dock":
      return "Toggle bottom dock";
    default:
      return "Toggle panel";
  }
}
