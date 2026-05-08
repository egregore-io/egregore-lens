import { createContext, useContext, useEffect, useState } from "react";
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
} from "lucide-react";
import type { TabsNode, SlotKind } from "@/lib/layout";
import { getSurface } from "@/lib/surfaces";
import { useLayoutMax } from "./LayoutMaxContext";
import { useHeaderPortal } from "./HeaderPortal";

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
  const initial = node.active ?? node.surfaces[0];
  const [active, setActive] = useState(initial ?? "");
  const { maximized, toggle, toggleRail, toggleDock, toggleSide } = useLayoutMax();
  const { sideTabsTarget } = useHeaderPortal();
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

  if (node.surfaces.length === 0) return null;

  if (node.surfaces.length === 1) {
    const id = node.surfaces[0];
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

  const ctx: SlotContextValue = {
    slot: node.slot,
    active: active || node.surfaces[0],
    setActive,
  };

  useEffect(() => {
    const activate = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const surfaceId = event.detail?.surfaceId;
      if (typeof surfaceId !== "string") return;
      if (!node.surfaces.includes(surfaceId)) return;
      setActive(surfaceId);
    };
    window.addEventListener("lens:activate-surface", activate);
    return () => window.removeEventListener("lens:activate-surface", activate);
  }, [node.surfaces]);

  const isPortaledSideTabs = node.slot === "side" && sideTabsTarget != null;
  const tabsChrome = (
    <TabsList
      className={
        isPortaledSideTabs
          ? "flex h-full w-full shrink-0 items-center gap-1 rounded-none border-0 bg-transparent px-0 py-0"
          : "flex h-8 w-full shrink-0 items-center gap-0.5 rounded-none border-0 bg-transparent px-1.5 pt-1 pb-1"
      }
    >
      {node.surfaces.map((id) => {
        const def = getSurface(id);
        const Icon = def?.Icon;
        return (
          <TabsTrigger
            key={id}
            value={id}
            className={
              isPortaledSideTabs
                ? "inline-flex h-6 w-auto flex-none items-center gap-1 rounded-md border border-transparent px-1.5 text-[11px] leading-none text-muted-foreground data-[state=active]:border-border data-[state=active]:bg-secondary data-[state=active]:text-foreground data-[state=active]:shadow-none"
                : "inline-flex h-6 w-auto flex-none items-center gap-1 rounded-md px-1.5 text-[11px] text-muted-foreground data-[state=active]:bg-secondary data-[state=active]:text-foreground data-[state=active]:shadow-none"
            }
          >
            {Icon && <Icon className="size-3" />}
            <span>{def?.title ?? id}</span>
          </TabsTrigger>
        );
      })}

      <span className="flex-1" />

      {!isPortaledSideTabs && (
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
        className="flex h-full w-full flex-col pt-9"
      >
        {portaledTabsChrome ?? tabsChrome}

        {node.surfaces.map((id) => (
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
