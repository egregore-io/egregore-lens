import {
  Fragment,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { PanelImperativeHandle } from "react-resizable-panels";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";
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

  const { dockOpen, railOpen, sideOpen } = useLayoutMax();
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
    if (open && h.isCollapsed()) h.expand();
    else if (!open && !h.isCollapsed()) h.collapse();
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

  return (
    <ResizablePanelGroup
      id={`group:${path}`}
      orientation={node.direction === "horizontal" ? "horizontal" : "vertical"}
      className={`h-full w-full panel-animated ${dragging ? "panel-dragging" : ""}`}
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

function MeasuredSlot({
  slot,
  children,
}: {
  slot: SlotKind | null;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (slot !== "rail" && slot !== "side") return;
    const el = ref.current;
    if (!el) return;

    const publish = () => {
      const width = el.getBoundingClientRect().width;
      if (width > 0) {
        document.documentElement.style.setProperty(
          slot === "rail" ? "--rail-panel-width-px" : "--side-panel-width-px",
          `${width}px`,
        );
      }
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
    <div ref={ref} className="h-full w-full min-w-0">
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
