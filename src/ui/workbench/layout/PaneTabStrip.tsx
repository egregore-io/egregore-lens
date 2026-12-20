/**
 * A work-area pane's tab strip (T-910 story 1, main-v3 / narrow-v3 / jump-v3).
 *
 *   [mark title ×] [mark title] … [⋯ n more]
 *
 * Every pane draws it the same way, wherever the pane sits. A tab is one
 * open thing (a SurfaceInstance), drawn with the same PaneTab the right
 * rail's strip uses; clicking it shows it, × closes it through
 * the frame's own Close (so its close policy and guards apply), dragging it
 * onto another pane's strip or edge moves it there with its state. Tabs that
 * do not fit fold into "⋯ n more"; the active tab always stays visible. A tab
 * the user just jumped to (opened while already open) flashes.
 */
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
} from "react";
import { MoreHorizontal } from "lucide-react";
import type { LayoutPort } from "@/ports";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/ui/design/primitives";
import { paneTabStripShortcuts } from "@/ui/design/patterns/navigation/tabShortcuts";
import {
  notifySurfaceOpenRequested,
  useSurfaceRevealFlash,
} from "@/stores/workbench/layout/surfaceReveal";
import type { SurfaceInstance, TileLeaf } from "@/ui/workbench/protocol/tiling";
import { leafTabIds } from "@/ui/workbench/protocol/paneTabs";
import { SurfaceMark } from "@/ui/workbench/frame/SurfaceMark";
import { PaneTab } from "@/ui/workbench/frame/PaneTab";
import { surfaceToPane } from "@/ui/workbench/surfaces/surfacePaneBridge";
import { surfaceForDisplay } from "@/ui/workbench/surfaces/surfaceForDisplay";
import { SurfaceTabStripMenu } from "@/ui/workbench/frame/SurfaceTabMenu";
import { runSurfaceFrameAction } from "@/ui/workbench/frame/useSurfaceFrameHotkeys";
import {
  computeTabOverflow,
  droppedOutsideWindow,
  isPaneTabDrag,
  PANE_TAB_MIME,
  paneTabWindowMime,
  tabDropIndex, beginPaneTabDrag } from "./paneTabStripModel";
import { MAIN_WINDOW_ID, osWindowsAvailable } from "@/stores/workbench/windows/osWindows";
import { canTabLeaveWindow } from "@/ui/workbench/protocol/layoutReducer";
import { popOutTab } from "@/ui/workbench/windows/tabTransfer";
import "./paneTabs.css";

/** Room kept for the "⋯ n more" button when tabs overflow. */
const MORE_BUTTON_WIDTH = 88;
/** A tab not measured yet (folded since first render): a rough width. */
function estimatedTabWidth(title: string): number {
  return 44 + Math.min(title.length, 28) * 7;
}

export function PaneTabStrip({
  leaf,
  port,
  visibleSurfaceId,
}: {
  leaf: TileLeaf;
  port: LayoutPort;
  /** The tab the pane shows (the active tab). */
  visibleSurfaceId: string;
}) {
  const tabs = useMemo(
    () =>
      leafTabIds(leaf)
        .map((id) => surfaceForDisplay(port.state.surfaces[id]))
        .filter((surface): surface is SurfaceInstance => Boolean(surface)),
    [leaf, port.state.surfaces],
  );
  const flashing = useSurfaceRevealFlash();
  const containerRef = useRef<HTMLDivElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const widths = useRef(new Map<string, number>());
  const tabRefs = useRef(new Map<string, HTMLElement>());
  const [available, setAvailable] = useState(0);
  const [dropIndex, setDropIndex] = useState<number | null>(null);

  const activeIndex = tabs.findIndex((tab) => tab.id === visibleSurfaceId);
  const tabWidths = tabs.map(
    (tab) => widths.current.get(tab.id) ?? estimatedTabWidth(tab.title),
  );
  const { visible, hidden } = computeTabOverflow(
    tabWidths,
    activeIndex,
    available,
    MORE_BUTTON_WIDTH,
  );
  const shown = visible.map((index) => tabs[index]!);
  const folded = hidden.map((index) => tabs[index]!);

  // Measure the strip and the tabs on screen; re-run when either changes.
  // A single tab never folds into the overflow button, so skip synchronous
  // DOM reads until multiple tabs are present (avoids forced layout on chat
  // switches and desktop/phone breakpoint transitions).
  const shownKey = shown.map((tab) => `${tab.id}:${tab.title}`).join("|");
  const canOverflow = tabs.length > 1;
  useLayoutEffect(() => {
    if (!canOverflow) return undefined;
    // Measure before folding. The overflow button already consumes part of this budget.
    const strip = containerRef.current;
    if (!strip) return undefined;
    const updateAvailable = (width: number) => {
      setAvailable((prev) => (Math.abs(prev - width) < 0.5 ? prev : width));
    };
    const measureTabs = () => {
      for (const [id, element] of tabRefs.current) {
        const width = element.getBoundingClientRect().width;
        if (width > 0) widths.current.set(id, width);
      }
    };
    measureTabs();
    updateAvailable(strip.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver((entries) => {
      measureTabs();
      const entry = entries[entries.length - 1];
      const nextWidth = entry?.contentRect?.width ?? strip.getBoundingClientRect().width;
      updateAvailable(nextWidth);
    });
    observer.observe(strip);
    return () => observer.disconnect();
  }, [canOverflow, shownKey]);

  const select = useCallback(
    (surfaceId: string) => {
      notifySurfaceOpenRequested({ surfaceId });
      port.focusSurface(surfaceId);
    },
    [port],
  );
  const close = useCallback(
    (surfaceId: string) => {
      runSurfaceFrameAction(port, "close", surfaceId);
    },
    [port],
  );

  const onDragStart = (event: DragEvent<HTMLElement>, surface: SurfaceInstance) => {
    event.dataTransfer.setData(PANE_TAB_MIME, surface.id);
    event.dataTransfer.setData(paneTabWindowMime(port.windowId ?? MAIN_WINDOW_ID), surface.id);
    event.dataTransfer.setData("text/plain", surface.title);
    event.dataTransfer.effectAllowed = "move";
    beginPaneTabDrag();
  };
  // T-1806 (T-910 story 4, popout-v5 A): a tab let go outside the window, with no pane
  // taking it, moves to a new OS window of its own, where it was dropped.
  const onDragEnd = (event: DragEvent<HTMLElement>, surface: SurfaceInstance) => {
    setDropIndex(null);
    if (!osWindowsAvailable() || typeof window === "undefined") return;
    if (!droppedOutsideWindow(event, { width: window.innerWidth, height: window.innerHeight })) return;
    if (!canTabLeaveWindow(port.getState?.() ?? port.state, surface.id)) return;
    void popOutTab(port, surface.id, {
      width: 980,
      height: 720,
      x: Math.round(event.screenX - 120),
      y: Math.round(event.screenY - 20),
    });
  };
  const dropAt = (event: DragEvent<HTMLElement>, index: number) => {
    const surfaceId = event.dataTransfer.getData(PANE_TAB_MIME);
    setDropIndex(null);
    if (!surfaceId) return;
    event.preventDefault();
    event.stopPropagation();
    port.moveTab?.(surfaceId, { kind: "tab", leafId: leaf.id, index });
  };
  const stripIndexOf = (surfaceId: string) => tabs.findIndex((tab) => tab.id === surfaceId);

  return (
    <div
      ref={containerRef}
      className="lens-pane-tabs"
      data-pane-tabs={leaf.id}
      data-no-drag=""
      onDragOver={(event) => {
        if (!isPaneTabDrag(event.dataTransfer)) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = "move";
        if (event.target === event.currentTarget) setDropIndex(tabs.length);
      }}
      onDragLeave={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        setDropIndex(null);
      }}
      onDrop={(event) => dropAt(event, dropIndex ?? tabs.length)}
    >
      <SurfaceTabStripMenu surfaces={tabs} port={port} stripRef={stripRef}>
        <div
          ref={stripRef}
          className="lens-pane-tabs-scroll"
          role="tablist"
          aria-label="Tabs"
          {...paneTabStripShortcuts(visibleSurfaceId, close)}
        >
          {shown.map((surface) => {
            const active = surface.id === visibleSurfaceId;
            const closable = surface.closePolicy !== "locked";
            const index = stripIndexOf(surface.id);
            return (
              <PaneTab
                key={surface.id}
                ref={(element: HTMLButtonElement | null) => {
                  if (element) tabRefs.current.set(surface.id, element);
                  else tabRefs.current.delete(surface.id);
                }}
                pane={surfaceToPane(surface, active)}
                surface={surface}
                port={port}
                isActive={active}
                onSelect={select}
                onDoubleClick={active ? () => runSurfaceFrameAction(port, "expand", surface.id) : undefined}
                onClose={(pane) => close(pane.surfaceId ?? pane.id)}
                size="xs"
                className="lens-pane-tab"
                data-active={active ? "true" : "false"}
                data-flash={flashing === surface.id ? "true" : undefined}
                data-drop-before={dropIndex === index ? "true" : undefined}
                data-drop-after={
                  dropIndex === index + 1 && index === tabs.length - 1 ? "true" : undefined
                }
                data-surface-tab={surface.id}
                title={surface.title}
                draggable
                onDragStart={(event) => onDragStart(event, surface)}
                onDragEnd={(event) => onDragEnd(event, surface)}
                onDragOver={(event) => {
                  if (!isPaneTabDrag(event.dataTransfer)) return;
                  event.preventDefault();
                  event.stopPropagation();
                  event.dataTransfer.dropEffect = "move";
                  setDropIndex(
                    tabDropIndex(event.currentTarget.getBoundingClientRect(), index, event.clientX),
                  );
                }}
                onDrop={(event) =>
                  dropAt(
                    event,
                    tabDropIndex(event.currentTarget.getBoundingClientRect(), index, event.clientX),
                  )
                }
                onAuxClick={(event) => {
                  if (event.button === 1 && closable) {
                    event.preventDefault();
                    close(surface.id);
                  }
                }}
              />
            );
          })}
        </div>
      </SurfaceTabStripMenu>
      {folded.length > 0 ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="xs"
              className="lens-pane-tabs-more"
              aria-label={`${folded.length} more tabs`}
              title={`${folded.length} more tabs`}
              data-pane-tabs-more=""
            >
              <MoreHorizontal aria-hidden="true" />
              <span>{folded.length} more</span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuLabel>This pane</DropdownMenuLabel>
            {folded.map((surface) => (
              <DropdownMenuItem
                key={surface.id}
                data-surface-tab={surface.id}
                onSelect={() => select(surface.id)}
              >
                <SurfaceMark surface={surface} />
                {surface.title}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </div>
  );
}
