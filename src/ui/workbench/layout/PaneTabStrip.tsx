/**
 * A work-area pane's tab strip (story 1, main design / narrow design / jump design).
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
import { PaneTab, TabSignOf } from "@/ui/workbench/frame/PaneTab";
import { surfaceToPane } from "@/ui/workbench/surfaces/surfacePaneBridge";
import { surfaceForDisplay } from "@/ui/workbench/surfaces/surfaceForDisplay";
import { SurfaceTabStripMenu } from "@/ui/workbench/frame/SurfaceTabMenu";
import { runSurfaceFrameAction } from "@/ui/workbench/frame/useSurfaceFrameHotkeys";
import { computeTabOverflow, openAndLastTabs } from "./paneTabStripModel";
import { useOtherTabs } from "./everyTab";
import { TabMotion } from "@/ui/design/motion/TabMotion";
import { drawTabsAlong } from "./edgeMoves";
import { stepTab } from "./stepTab";
import { TabHand } from "./TabHand";
import { closedWidth, dealTabs } from "./tabHandShape";
import { isChatSurface } from "./warmTabs";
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
  const [rem, setRem] = useState(16);

  const others = useOtherTabs();
  // The chats lie together as one hand, which gives way like one tab. A theme that lays its tabs itself gets them one by one.
  const dealt = dealTabs(tabs, (tab) => others === null && isChatSurface(tab));
  const activeIndex = dealt.findIndex((one) => (one.hand ?? [one.tab]).some((tab) => tab.id === visibleSurfaceId));
  const tabWidths = dealt.map((one) => one.hand ? closedWidth(one.hand.length) * rem
    : widths.current.get(one.tab.id) ?? estimatedTabWidth(one.tab.title));
  const { visible, hidden } = others === null
    ? computeTabOverflow(tabWidths, activeIndex, available, MORE_BUTTON_WIDTH)
    : openAndLastTabs(dealt.length, activeIndex, others);
  const shown = visible.map((index) => dealt[index]!);
  const folded = hidden.flatMap((index) => dealt[index]!.hand ?? [dealt[index]!.tab!]);

  // Measure the strip and the tabs on screen; re-run when either changes.
  // A single tab never folds into the overflow button, so skip synchronous
  // DOM reads until multiple tabs are present (avoids forced layout on chat
  // switches and desktop/phone breakpoint transitions).
  const shownKey = shown.flatMap((one) => one.hand ?? [one.tab]).map((tab) => `${tab.id}:${tab.title}`).join("|");
  const canOverflow = tabs.length > 1 && others === null;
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
    setRem(parseFloat(getComputedStyle(document.documentElement).fontSize) || 16);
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

  const tabOf = (surface: SurfaceInstance) => {
    const active = surface.id === visibleSurfaceId;
    const closable = surface.closePolicy !== "locked";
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
        data-surface-tab={surface.id}
        title={surface.title}
        onAuxClick={(event) => {
          if (event.button === 1 && closable) {
            event.preventDefault();
            close(surface.id);
          }
        }}
      />
    );
  };

  return (
    <div
      ref={containerRef}
      className="lens-pane-tabs"
      data-hand-strip=""
      data-pane-tabs={leaf.id}
      data-no-drag=""
    >
      <SurfaceTabStripMenu surfaces={tabs} port={port} stripRef={stripRef}>
        <div
          ref={stripRef}
          className="lens-pane-tabs-scroll"
          role="tablist"
          aria-label="Tabs"
          {...paneTabStripShortcuts(visibleSurfaceId, close, (id, step) => stepTab(port, id, step))}
        >
          {shown.map((one) => one.hand ? (
            <TabHand key="hand" ids={one.hand.map((surface) => surface.id)} active={visibleSurfaceId} onSelect={select}>
              {(id) => tabOf(one.hand.find((surface) => surface.id === id)!)}
            </TabHand>
          ) : tabOf(one.tab))}
          <TabMotion within={stripRef} stamp={shown.map((one) => one.hand ? "@hand" : one.tab.id).join("\n")} after=".lens-pane-tabs-more" along={drawTabsAlong} />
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
                <TabSignOf surface={surface} />
                {surface.title}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </div>
  );
}
