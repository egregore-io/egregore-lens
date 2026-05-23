import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
} from "react";
import type { PanelImperativeHandle } from "react-resizable-panels";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";
import { recordPerfTrace, setPerfFrameMonitor } from "@/dev/perfTrace";
import type { LayoutNode, SplitNode, SlotKind } from "@/lib/layout";
import { SlotFrame } from "./SlotFrame";
import { useLayoutMax } from "./LayoutMaxContext";

// Drag a non-rail / non-center slot past this many percent of its parent
// split and we snap-maximize it. Matches the behavior the user expects when
// dragging the explorer all the way to the rail.
const SNAP_THRESHOLD = 78;
// Symmetric snap-to-close: drag a closable slot below this and it folds
// away. The user has to actively pull it past the threshold (we only fire
// when crossing from above), so casual resizing within a few percent of
// the edge doesn't accidentally trigger.
const CLOSE_THRESHOLD = 6;
const RAIL_CONTENT_STEP_PX = 28;
const PANEL_OPEN_ANIMATION_MS = 360;
const RAIL_PANEL_CLOSE_ANIMATION_MS = 220;
const SIDE_PANEL_CLOSE_ANIMATION_MS = 360;

export function LayoutTree({
  node,
  path = "root",
}: {
  node: LayoutNode;
  path?: string;
}) {
  if (node.type === "split") return <SplitRenderer node={node} path={path} />;
  return <SlotFrame node={node} />;
}

function SplitRenderer({ node, path }: { node: SplitNode; path: string }) {
  const {
    maximized,
    suppressPanelAnimation,
    toggle,
    toggleRail,
    toggleSide,
    toggleDock,
  } = useLayoutMax();
  const prevSizes = useRef<Record<number, number>>({});
  // Snap-close slot accumulates while dragging; useDragging fires it on
  // pointerup so we never toggle React state mid-drag.
  const pendingCloseRef = useRef<SlotKind | null>(null);

  const handleResize = (idx: number, size: number) => {
    const child = node.children[idx];
    if (child.type !== "tabs") return;
    const slot = child.slot;
    const prev = prevSizes.current[idx] ?? size;
    prevSizes.current[idx] = size;

    // Publish slot widths as CSS vars so the AppHeader's left section can
    // mirror the rail's actual rendered width. Skip the size=0 event v4
    // emits when a panel unmounts on toggle so --rail-width holds at the
    // last-known width. The header rail-control follows --rail-width
    // (animates with the panel below; no overhang).
    if (size > 0) {
      if (slot === "rail") {
        document.documentElement.style.setProperty("--rail-width", `${size}%`);
      } else if (slot === "side") {
        document.documentElement.style.setProperty("--side-width", `${size}%`);
      }
    }
    // Don't fire snaps mid-maximize — the layout change from toggling would
    // itself trigger onResize and loop.
    if (maximized != null) return;
    // Snap only triggers while the user is actively dragging a handle.
    // Otherwise mount-time renormalization (panel briefly below 6% as the
    // group settles) would snap-close the panel the user just opened.
    if (!draggingRef.current) return;

    // Snap-maximize: drag a non-rail / non-center slot past 78% and it
    // takes over the row.
    if (slot !== "rail" && slot !== "center") {
      if (prev < SNAP_THRESHOLD && size >= SNAP_THRESHOLD) {
        toggle(slot);
        return;
      }
    }

    // Snap-close: rail / side / dock collapse when the user has dragged
    // them to (or under) the effective close threshold. Threshold is at
    // least CLOSE_THRESHOLD, but we also catch min-pinned panels (rail
    // minSize 12) by including `minSize` in the trigger band — v4 stops
    // emitting onResize once the panel is at its minimum, so a strict
    // falling-edge check could miss snap entirely. Toggling happens on
    // pointerup (see useDragging), never during the drag — unmounting
    // mid-drag strands v4's listeners and crashes the group.
    const minSize = node.minSizes?.[idx] ?? 0;
    const closeAt = Math.max(CLOSE_THRESHOLD, minSize + 1);
    if (size <= closeAt) {
      pendingCloseRef.current = slot;
    }
  };

  // Find which child contains the maximized slot (if any). When a child does,
  // hide its non-rail siblings so the maximized slot expands across them.
  // Rail leaves stay visible — we want the side slot to "max up to the left
  // panel" (rail), not vanish behind a fullscreen view.
  const ancestorIdx =
    maximized != null
      ? node.children.findIndex((c) => containsSlot(c, maximized))
      : -1;

  const { dockOpen, railOpen, railFadingOut, sideOpen } = useLayoutMax();
  // Rail / side / dock stay mounted across toggles — toggling drives
  // v4's collapsible API (panel.collapse() / .expand()) instead of
  // unmount/remount, so the close path animates the same way as open
  // (chat panel grows/shrinks via the .panel-animated transition while
  // the closing panel slides to collapsedSize=0% at the same time).
  const visibleChildren = node.children
    .map((child, idx) => ({ child, idx }))
    .filter(({ child, idx }) => {
      // collapseWhenEmpty: leaf with no surfaces drops out.
      if (
        child.type === "tabs" &&
        child.collapseWhenEmpty &&
        child.surfaces.length === 0
      ) {
        return false;
      }
      // Maximize: hide non-ancestor siblings except rail.
      if (ancestorIdx >= 0 && idx !== ancestorIdx) {
        if (!isRailLeaf(child)) return false;
      }
      return true;
    });

  // Imperative panel handles for the collapsible slots — keyed by slot so
  // the railOpen/sideOpen/dockOpen effects below can drive the right one.
  const panelHandlesRef = useRef<Map<SlotKind, PanelImperativeHandle | null>>(
    new Map(),
  );
  const setPanelHandle = (slot: SlotKind) => (h: PanelImperativeHandle | null) => {
    panelHandlesRef.current.set(slot, h);
  };
  const driveCollapsible = (slot: SlotKind, open: boolean) => {
    const h = panelHandlesRef.current.get(slot);
    if (!h) return;
    const idx = node.children.findIndex(
      (child) => child.type === "tabs" && child.slot === slot,
    );
    const restoreSize = pct(idx >= 0 ? node.sizes?.[idx] : undefined);
    const minSize = idx >= 0 ? node.minSizes?.[idx] ?? 0 : 0;
    const stuckClosedAt = Math.max(CLOSE_THRESHOLD, minSize + 1);

    if (open) {
      const currentSize = h.getSize().asPercentage;
      if (h.isCollapsed() || currentSize <= stuckClosedAt) {
        if (restoreSize) h.resize(restoreSize);
        else h.expand();
      }
    } else if (!h.isCollapsed()) {
      h.collapse();
    }
  };
  useEffect(() => {
    driveCollapsible("rail", railOpen);
  }, [railOpen]);
  useEffect(() => {
    driveCollapsible("side", sideOpen);
  }, [sideOpen]);
  useEffect(() => {
    driveCollapsible("dock", dockOpen);
  }, [dockOpen]);

  // When maximized, hand the ancestor the leftover space so siblings keep
  // their original sizes (rail at 18 stays at 18) and the maximized slot
  // absorbs everything that was hidden. Otherwise react-resizable-panels
  // renormalizes proportionally and the rail balloons.
  const otherSizesSum = visibleChildren
    .filter(({ idx }) => idx !== ancestorIdx)
    .reduce((sum, { idx }) => sum + (node.sizes?.[idx] ?? 0), 0);
  const ancestorOverride =
    ancestorIdx >= 0 ? Math.max(0, 100 - otherSizesSum) : null;

  // Drag detection — while the user is actively dragging a handle we
  // suppress the panel-animated transition so the resize is 1:1 with the
  // pointer. Document-level listeners since handles live across many groups.
  // Snap logic also keys off this so spurious onResize events fired during
  // mount / layout normalization don't accidentally trigger snap-close.
  // On release we fire any pending snap-close so the panel only unmounts
  // after the drag is fully done.
  const { dragging, draggingRef } = useDragging(() => {
    const slot = pendingCloseRef.current;
    pendingCloseRef.current = null;
    if (slot === "rail") toggleRail();
    else if (slot === "side") toggleSide();
    else if (slot === "dock") toggleDock();
  });

  const railMainSplit = getRailMainSplit(visibleChildren);
  if (maximized == null && node.direction === "horizontal" && railMainSplit != null) {
    return (
      <RailMainSplitRenderer
        path={path}
        node={node}
        rail={railMainSplit.rail}
        main={railMainSplit.main}
        railOpen={railOpen}
        suppressPanelAnimation={suppressPanelAnimation}
        railFadingOut={railFadingOut}
        onCloseRail={toggleRail}
      />
    );
  }

  const centerSideSplit = getCenterSideSplit(visibleChildren);
  if (maximized == null && node.direction === "horizontal" && centerSideSplit != null) {
    return (
      <CenterSideSplitRenderer
        path={path}
        node={node}
        center={centerSideSplit.center}
        side={centerSideSplit.side}
        sideOpen={sideOpen}
        suppressPanelAnimation={suppressPanelAnimation}
        onCloseSide={toggleSide}
        onMaximizeSide={() => toggle("side")}
      />
    );
  }

  return (
    <ResizablePanelGroup
      id={`group:${path}`}
      orientation={node.direction === "horizontal" ? "horizontal" : "vertical"}
      className={`h-full w-full panel-animated ${
        dragging || suppressPanelAnimation ? "panel-dragging" : ""
      }`}
    >
      {visibleChildren.map(({ child, idx }, i) => {
        const baseSize = node.sizes?.[idx];
        const size = idx === ancestorIdx ? ancestorOverride ?? baseSize : baseSize;
        const minSize = node.minSizes?.[idx];
        const maxSize = node.maxSizes?.[idx];
        const childPath = `${path}/${idx}`;
        const panelId = `panel:${childPath}`;
        // Mark rail / side / dock collapsible so the AppHeader toggles
        // can call panel.collapse()/.expand() and animate symmetrically.
        const collapsibleSlot =
          child.type === "tabs" &&
          (child.slot === "rail" || child.slot === "side" || child.slot === "dock")
            ? child.slot
            : null;
        // v4 quirk: numbers are interpreted as PIXELS, strings ending in `%`
        // are percent. Pass strings so 25 means 25% (not 25px).
        return (
          <Fragment key={`leaf-${idx}`}>
            {i > 0 && <ResizableHandle />}
            <ResizablePanel
              id={panelId}
              defaultSize={pct(size)}
              minSize={pct(minSize)}
              maxSize={pct(maxSize)}
              collapsible={collapsibleSlot != null || undefined}
              collapsedSize={collapsibleSlot != null ? "0%" : undefined}
              panelRef={collapsibleSlot ? setPanelHandle(collapsibleSlot) : undefined}
              onResize={(s) => handleResize(idx, s.asPercentage)}
            >
              <MeasuredSlot slot={child.type === "tabs" ? child.slot : null}>
                <LayoutTree node={child} path={childPath} />
              </MeasuredSlot>
            </ResizablePanel>
          </Fragment>
        );
      })}
    </ResizablePanelGroup>
  );
}

function RailMainSplitRenderer({
  path,
  node,
  rail,
  main,
  railOpen,
  railFadingOut,
  suppressPanelAnimation,
  onCloseRail,
}: {
  path: string;
  node: SplitNode;
  rail: IndexedLayoutChild;
  main: IndexedLayoutChild;
  railOpen: boolean;
  railFadingOut: boolean;
  suppressPanelAnimation: boolean;
  onCloseRail: () => void;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const latestRailRatioRef = useRef((node.sizes?.[rail.idx] ?? 18) / 100);
  const previousRailOpenRef = useRef(railOpen);
  const [railRatio, setRailRatio] = useState(latestRailRatioRef.current);
  const [railResizeDragging, setRailResizeDragging] = useState(false);
  const [railClosing, setRailClosing] = useState(false);
  const railClosingThisRender = previousRailOpenRef.current && !railOpen;
  const isRailClosing = !railOpen && (railClosingThisRender || railClosing);

  useEffect(() => {
    latestRailRatioRef.current = railRatio;
    const width = railOpen ? `${railRatio * 100}%` : "0%";
    document.documentElement.style.setProperty("--rail-width", width);
    const root = rootRef.current;
    root?.style.setProperty("--rail-split-width", width);
    if (root && railOpen) {
      const widthPx = root.getBoundingClientRect().width * railRatio;
      root.style.setProperty("--rail-content-width", `${widthPx}px`);
      document.documentElement.style.setProperty(
        "--rail-panel-width-px",
        `${widthPx}px`,
      );
    }
  }, [railOpen, railRatio]);

  useEffect(() => {
    if (previousRailOpenRef.current === railOpen) return;
    const closing = previousRailOpenRef.current && !railOpen;
    previousRailOpenRef.current = railOpen;
    if (suppressPanelAnimation) {
      setRailClosing(false);
      return;
    }

    setRailClosing(closing);
    if (!closing) return;
    const timeoutId = window.setTimeout(
      () => setRailClosing(false),
      RAIL_PANEL_CLOSE_ANIMATION_MS,
    );
    return () => window.clearTimeout(timeoutId);
  }, [railOpen, suppressPanelAnimation]);

  const railMin = node.minSizes?.[rail.idx] ?? 0;
  const mainMin = node.minSizes?.[main.idx] ?? 0;
  const railMax = node.maxSizes?.[rail.idx] ?? Math.max(0, 100 - mainMin);
  const railWidth = railOpen ? `${railRatio * 100}%` : "0%";
  const renderedRailWidth = railResizeDragging
    ? "var(--rail-split-width)"
    : railWidth;

  const beginDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !railOpen) return;
    const root = rootRef.current;
    if (!root) return;

    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);

    const handle = event.currentTarget;
    const pointerId = event.pointerId;
    const bounds = root.getBoundingClientRect();
    const minRatio = railMin / 100;
    const maxRatio = railMax / 100;
    const closeRatio = Math.max(CLOSE_THRESHOLD, railMin + 1) / 100;
    const startingRatio = latestRailRatioRef.current;
    let committedContentWidthPx = bounds.width * startingRatio;
    let frameId: number | null = null;
    let pendingClientX = event.clientX;
    let nextRatio = startingRatio;

    const applyPanelWidth = (ratio: number) => {
      const width = `${ratio * 100}%`;
      latestRailRatioRef.current = ratio;
      root.style.setProperty("--rail-split-width", width);
      document.documentElement.style.setProperty(
        "--rail-panel-width-px",
        `${bounds.width * ratio}px`,
      );
    };

    const commitContentWidth = (widthPx: number) => {
      committedContentWidthPx = widthPx;
      root.style.setProperty("--rail-content-width", `${widthPx}px`);
    };

    const updateFromPointer = (clientX: number, commit = false) => {
      const startedAt = performance.now();
      const rawRatio = (clientX - bounds.left) / bounds.width;
      nextRatio = clamp(rawRatio, minRatio, maxRatio);
      applyPanelWidth(nextRatio);

      const nextWidthPx = bounds.width * nextRatio;
      if (
        commit ||
        Math.abs(nextWidthPx - committedContentWidthPx) >= RAIL_CONTENT_STEP_PX
      ) {
        commitContentWidth(nextWidthPx);
      }
      recordPerfTrace("panel.rail.dragFrame", performance.now() - startedAt, {
        commit,
        widthPx: Math.round(nextWidthPx),
      });
    };

    const move = (moveEvent: globalThis.PointerEvent) => {
      moveEvent.preventDefault();
      pendingClientX = moveEvent.clientX;
      if (frameId == null) {
        frameId = window.requestAnimationFrame(() => {
          frameId = null;
          updateFromPointer(pendingClientX);
        });
      }
    };

    const stop = (stopEvent?: Event) => {
      if (frameId != null) {
        window.cancelAnimationFrame(frameId);
        frameId = null;
      }
      if (stopEvent instanceof globalThis.PointerEvent) {
        pendingClientX = stopEvent.clientX;
      }
      updateFromPointer(pendingClientX, true);
      if (handle.hasPointerCapture(pointerId)) {
        handle.releasePointerCapture(pointerId);
      }
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
      window.removeEventListener("blur", stop);
      setLensPanelDragActive(false);
      setRailResizeDragging(false);

      if (nextRatio <= closeRatio) {
        applyPanelWidth(startingRatio);
        commitContentWidth(bounds.width * startingRatio);
        onCloseRail();
        return;
      }
      setRailRatio(nextRatio);
    };

    setRailResizeDragging(true);
    setLensPanelDragActive(true);
    commitContentWidth(committedContentWidthPx);
    updateFromPointer(event.clientX);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
    window.addEventListener("blur", stop);
  };

  return (
    <div
      id={`group:${path}`}
      ref={rootRef}
      className={`relative flex h-full w-full overflow-hidden panel-animated ${
        railResizeDragging || suppressPanelAnimation ? "panel-dragging" : ""
      } ${
        railResizeDragging ? "cursor-col-resize" : ""
      }`}
      style={{ "--rail-split-width": railWidth } as CSSProperties}
    >
      <div
        id={`panel:${path}/${rail.idx}`}
        data-panel
        data-width-panel
        data-rail-closing={isRailClosing ? "true" : undefined}
        aria-hidden={!railOpen}
        className={`h-full min-w-0 shrink-0 overflow-hidden will-change-[width] [contain:layout_paint_style] ${
          railResizeDragging || !railOpen ? "pointer-events-none" : ""
        }`}
        style={{ width: renderedRailWidth }}
      >
        <div
          data-rail-content
          data-rail-fading={railFadingOut ? "true" : undefined}
          className="h-full min-w-0"
          style={{ width: "var(--rail-content-width, 100%)" }}
        >
          <MeasuredSlot slot="rail">
            <LayoutTree node={rail.child} path={`${path}/${rail.idx}`} />
          </MeasuredSlot>
        </div>
      </div>
      {railOpen && (
        <RailSplitResizeHandle
          dragging={railResizeDragging}
          onPointerDown={beginDrag}
        />
      )}
      <div
        id={`panel:${path}/${main.idx}`}
        data-panel
        className="h-full min-w-0 flex-1 overflow-hidden [contain:layout_paint_style]"
      >
        <MeasuredSlot slot={main.child.type === "tabs" ? main.child.slot : null}>
          <LayoutTree node={main.child} path={`${path}/${main.idx}`} />
        </MeasuredSlot>
      </div>
    </div>
  );
}

function CenterSideSplitRenderer({
  path,
  node,
  center,
  side,
  sideOpen,
  suppressPanelAnimation,
  onCloseSide,
  onMaximizeSide,
}: {
  path: string;
  node: SplitNode;
  center: IndexedLayoutChild;
  side: IndexedLayoutChild;
  sideOpen: boolean;
  suppressPanelAnimation: boolean;
  onCloseSide: () => void;
  onMaximizeSide: () => void;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const latestSideRatioRef = useRef((node.sizes?.[side.idx] ?? 37) / 100);
  const previousSideOpenRef = useRef(sideOpen);
  const [sideRatio, setSideRatio] = useState(latestSideRatioRef.current);
  const [sideResizeDragging, setSideResizeDragging] = useState(false);
  const [sideTransitioning, setSideTransitioning] = useState(false);
  const [sideClosing, setSideClosing] = useState(false);
  const sideOpenChangedThisRender = previousSideOpenRef.current !== sideOpen;
  const sideClosingThisRender = previousSideOpenRef.current && !sideOpen;
  const isSideClosing = !sideOpen && (sideClosingThisRender || sideClosing);
  const freezeSideContents =
    !suppressPanelAnimation && (sideOpenChangedThisRender || sideTransitioning);

  useLayoutEffect(() => {
    latestSideRatioRef.current = sideRatio;
    const width = sideOpen ? `${sideRatio * 100}%` : "0%";
    const root = rootRef.current;
    document.documentElement.style.setProperty("--side-width", width);
    root?.style.setProperty("--side-split-width", width);
    if (root) {
      const bounds = root.getBoundingClientRect();
      const rootWidth = bounds.width;
      if (rootWidth > 0) {
        const stableContentWidth = Math.max(0, rootWidth * sideRatio);
        const stableContentWidthPx = `${stableContentWidth}px`;
        root.style.setProperty("--side-drawer-content-width", stableContentWidthPx);
        document.documentElement.style.setProperty(
          "--side-panel-width-px",
          stableContentWidthPx,
        );
        document.documentElement.style.setProperty(
          "--side-panel-left-px",
          `${bounds.right - stableContentWidth}px`,
        );
      }
    }
  }, [sideOpen, sideRatio]);

  useEffect(() => {
    if (previousSideOpenRef.current === sideOpen) return;
    const closing = previousSideOpenRef.current && !sideOpen;
    previousSideOpenRef.current = sideOpen;
    if (suppressPanelAnimation) {
      setSideTransitioning(false);
      setSideClosing(false);
      return;
    }

    setSideTransitioning(true);
    setSideClosing(closing);
    const timeoutId = window.setTimeout(
      () => {
        setSideTransitioning(false);
        setSideClosing(false);
      },
      closing ? SIDE_PANEL_CLOSE_ANIMATION_MS : PANEL_OPEN_ANIMATION_MS,
    );
    return () => window.clearTimeout(timeoutId);
  }, [sideOpen, suppressPanelAnimation]);

  const sideMin = node.minSizes?.[side.idx] ?? 0;
  const centerMin = node.minSizes?.[center.idx] ?? 0;
  const sideMax = node.maxSizes?.[side.idx] ?? Math.max(0, 100 - centerMin);
  const sideWidth = sideOpen ? `${sideRatio * 100}%` : "0%";

  const beginDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !sideOpen) return;
    const root = rootRef.current;
    if (!root) return;

    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);

    const handle = event.currentTarget;
    const pointerId = event.pointerId;
    const bounds = root.getBoundingClientRect();
    const minRatio = sideMin / 100;
    const maxRatio = sideMax / 100;
    const closeRatio = Math.max(CLOSE_THRESHOLD, sideMin + 1) / 100;
    const startingRatio = latestSideRatioRef.current;
    let frameId: number | null = null;
    let pendingClientX = event.clientX;
    let nextRatio = startingRatio;

    const clientToRatio = (clientX: number) =>
      clamp((bounds.right - clientX) / bounds.width, minRatio, maxRatio);

    const applyRatio = (ratio: number) => {
      const width = `${ratio * 100}%`;
      const widthPx = bounds.width * ratio;
      root.style.setProperty("--side-split-width", width);
      document.documentElement.style.setProperty(
        "--side-panel-width-px",
        `${widthPx}px`,
      );
      document.documentElement.style.setProperty(
        "--side-panel-left-px",
        `${bounds.right - widthPx}px`,
      );
      root.style.setProperty(
        "--side-drawer-content-width",
        `${widthPx}px`,
      );
    };

    const updateFromPointer = (clientX: number) => {
      const startedAt = performance.now();
      nextRatio = clientToRatio(clientX);
      latestSideRatioRef.current = nextRatio;
      applyRatio(nextRatio);
      recordPerfTrace("panel.side.dragFrame", performance.now() - startedAt, {
        widthPx: Math.round(bounds.width * nextRatio),
      });
    };

    const move = (moveEvent: globalThis.PointerEvent) => {
      moveEvent.preventDefault();
      pendingClientX = moveEvent.clientX;
      if (frameId == null) {
        frameId = window.requestAnimationFrame(() => {
          frameId = null;
          updateFromPointer(pendingClientX);
        });
      }
    };

    const stop = (stopEvent?: Event) => {
      if (frameId != null) {
        window.cancelAnimationFrame(frameId);
        frameId = null;
      }
      if (stopEvent instanceof globalThis.PointerEvent) {
        pendingClientX = stopEvent.clientX;
      }
      updateFromPointer(pendingClientX);
      if (handle.hasPointerCapture(pointerId)) {
        handle.releasePointerCapture(pointerId);
      }
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
      window.removeEventListener("blur", stop);
      setLensPanelDragActive(false);
      setSideResizeDragging(false);

      if (nextRatio <= closeRatio) {
        latestSideRatioRef.current = startingRatio;
        applyRatio(startingRatio);
        setSideRatio(startingRatio);
        onCloseSide();
        return;
      }
      if (nextRatio * 100 >= SNAP_THRESHOLD) {
        latestSideRatioRef.current = nextRatio;
        setSideRatio(nextRatio);
        onMaximizeSide();
        return;
      }
      latestSideRatioRef.current = nextRatio;
      setSideRatio(nextRatio);
    };

    setSideResizeDragging(true);
    setLensPanelDragActive(true);
    updateFromPointer(event.clientX);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
    window.addEventListener("blur", stop);
  };

  return (
    <div
      id={`group:${path}`}
      ref={rootRef}
      className={`relative flex h-full w-full overflow-hidden panel-animated ${
        sideResizeDragging || suppressPanelAnimation ? "panel-dragging" : ""
      } ${
        sideResizeDragging ? "cursor-col-resize" : ""
      }`}
      style={{ "--side-split-width": sideWidth } as CSSProperties}
    >
      <div
        id={`panel:${path}/${center.idx}`}
        data-panel
        className="h-full min-w-0 flex-1 overflow-hidden [contain:layout_paint_style]"
      >
        <MeasuredSlot slot="center">
          <LayoutTree node={center.child} path={`${path}/${center.idx}`} />
        </MeasuredSlot>
      </div>
      <div
        id={`panel:${path}/${side.idx}`}
        data-panel
        data-width-panel
        data-side-closing={isSideClosing ? "true" : undefined}
        aria-hidden={!sideOpen}
        className={`relative h-full min-w-0 shrink-0 overflow-hidden will-change-[width] [contain:layout_paint_style] ${
          sideResizeDragging || !sideOpen || freezeSideContents
            ? "pointer-events-none"
            : ""
        } ${
          freezeSideContents ? "panel-freeze-contents" : ""
        }`}
        style={{ width: "var(--side-split-width)" }}
      >
        {sideOpen && (
          <SideSplitResizeHandle
            dragging={sideResizeDragging}
            onPointerDown={beginDrag}
          />
        )}
        <div data-side-drawer-content className="h-full min-w-0">
          <MeasuredSlot slot="side">
            <LayoutTree node={side.child} path={`${path}/${side.idx}`} />
          </MeasuredSlot>
        </div>
      </div>
    </div>
  );
}

function SideSplitResizeHandle({
  dragging,
  onPointerDown,
}: {
  dragging: boolean;
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
}) {
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      onPointerDown={onPointerDown}
      className="absolute inset-y-0 left-0 z-20 w-1.5 -ml-[3px] touch-none select-none bg-transparent cursor-col-resize group"
    >
      <div
        className={`mx-auto h-full w-px transition-colors duration-200 ${
          dragging ? "bg-white/30" : "bg-white/5 group-hover:bg-white/20"
        }`}
      />
    </div>
  );
}

function RailSplitResizeHandle({
  dragging,
  onPointerDown,
}: {
  dragging: boolean;
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
}) {
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      onPointerDown={onPointerDown}
      className="relative z-20 h-full w-1.5 -mx-[3px] shrink-0 touch-none select-none bg-transparent cursor-col-resize group"
    >
      <div
        className={`mx-auto h-full w-px transition-colors duration-200 ${
          dragging ? "bg-white/30" : "bg-white/5 group-hover:bg-white/20"
        }`}
      />
    </div>
  );
}

interface IndexedLayoutChild {
  child: LayoutNode;
  idx: number;
}

function getCenterSideSplit(
  children: IndexedLayoutChild[],
): { center: IndexedLayoutChild; side: IndexedLayoutChild } | null {
  const center = children.find(
    ({ child }) => child.type === "tabs" && child.slot === "center",
  );
  const side = children.find(
    ({ child }) => child.type === "tabs" && child.slot === "side",
  );
  if (!center || !side) return null;
  if (children.length !== 2) return null;
  return { center, side };
}

function getRailMainSplit(
  children: IndexedLayoutChild[],
): { rail: IndexedLayoutChild; main: IndexedLayoutChild } | null {
  if (children.length !== 2) return null;
  const rail = children.find(
    ({ child }) => child.type === "tabs" && child.slot === "rail",
  );
  if (!rail) return null;
  const main = children.find(({ idx }) => idx !== rail.idx);
  if (!main) return null;
  return { rail, main };
}

function MeasuredSlot({
  slot,
  children,
}: {
  slot: SlotKind | null;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (slot !== "side") return;
    const el = ref.current;
    if (!el) return;

    const publish = () => {
      const startedAt = performance.now();
      const rect = el.getBoundingClientRect();
      const width = rect.width;
      if (width > 0) {
        document.documentElement.style.setProperty(
          "--side-panel-width-px",
          `${width}px`,
        );
        document.documentElement.style.setProperty(
          "--side-panel-left-px",
          `${rect.left}px`,
        );
      }
      recordPerfTrace(`slot.${slot}.publishWidth`, performance.now() - startedAt, {
        width: Math.round(width),
      });
    };

    publish();
    const ro = new ResizeObserver(publish);
    ro.observe(el);
    window.addEventListener("resize", publish);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", publish);
    };
  }, [slot]);

  return (
    <div
      ref={ref}
      className="h-full w-full min-w-0"
      data-lens-slot={slot ?? undefined}
    >
      {children}
    </div>
  );
}

function containsSlot(node: LayoutNode, slot: SlotKind): boolean {
  if (node.type === "tabs") return node.slot === slot;
  return node.children.some((c) => containsSlot(c, slot));
}

function isRailLeaf(node: LayoutNode): boolean {
  return node.type === "tabs" && node.slot === "rail";
}

// react-resizable-panels v4 reads number sizes as `px`. We work in percent,
// so format to a string with `%` suffix (or undefined to skip the prop).
function pct(value: number | undefined): string | undefined {
  return value == null ? undefined : `${value}%`;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
}

function setLensPanelDragActive(active: boolean): void {
  document.documentElement.dataset.lensPanelDragActive = active ? "true" : "false";
  setPerfFrameMonitor(active, "panel.dragFrames");
  window.dispatchEvent(
    new CustomEvent("lens-panel-drag-active", { detail: { active } }),
  );
}

// True while the user has a resize handle pressed. Both a state (for CSS)
// and a ref (for handlers that read in stable closures — the snap logic in
// onResize needs the latest value without re-binding the callback).
// react-resizable-panels v4 emits `data-separator` on its Separator; the
// shadcn wrapper additionally tags it with `data-slot=resizable-handle`.
// `onRelease` runs once on pointerup, after dragging flips back to false.
function useDragging(onRelease?: () => void): {
  dragging: boolean;
  draggingRef: React.MutableRefObject<boolean>;
} {
  const [dragging, setDragging] = useState(false);
  const draggingRef = useRef(false);
  const releaseRef = useRef(onRelease);
  releaseRef.current = onRelease;
  useEffect(() => {
    const set = (v: boolean) => {
      draggingRef.current = v;
      setDragging(v);
    };
    const onDown = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (t?.closest("[data-separator], [data-slot='resizable-handle']")) {
        set(true);
      }
    };
    const onUp = () => {
      const wasDragging = draggingRef.current;
      set(false);
      // Defer the snap-close toggle until after v4 has finished settling
      // its own pointer state. Toggling immediately would unmount the panel
      // while v4 is still cleaning up listeners and crash on the next mount.
      if (wasDragging) {
        const release = releaseRef.current;
        if (release) setTimeout(release, 0);
      }
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", onUp, true);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("pointercancel", onUp, true);
    };
  }, []);
  return { dragging, draggingRef };
}
