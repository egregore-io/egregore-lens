import {
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type CSSProperties,
  type DragEvent,
  type ReactNode,
} from "react";
import type { LayoutPort } from "@/ports";
import type { RegionChromeContract } from "@/ui/workbench/contracts";
import type { RegionId, SurfaceInstance } from "@/ui/workbench/protocol";
import { mainSurfaceHeaderInset } from "@/ui/workbench/protocol";
import { SurfaceFrame, type SurfaceFramePanel } from "@/ui/workbench/frame/SurfaceFrame";
import { SurfaceMark } from "@/ui/workbench/frame/SurfaceMark";
import { surfaceFramePolicyFor } from "@/ui/workbench/frame/surfaceFrameLayout";
import type { SurfacePlacement } from "@/ui/workbench/frame/surfaceHeader";
import { cn } from "@/lib/utils";
import { egregoreChatEnabled } from "@/lib/buildFeatures";
import { useDecoTheme } from "@/lib/lensTheme";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { CompanionControls } from "@/ui/workbench/frame/CompanionControls";
import { useTileRowExtras } from "@/ui/workbench/frame/tileRowExtras";
import { isPaneTabDrag, paneDropZoneAt, PANE_TAB_MIME, TAB_DROP_DWELL_MS, type PaneDropZone } from "./paneTabStripModel";

// The tile's frame: the ONE surface frame (frame/SurfaceFrame) in a tiled
// placement. It knows nothing about the surface's feature internals; the
// general controls come from the frame's action list by placement policy, and
// the surface supplies its own items through `useSurfaceHeader`.
export function TileFrame({
  chrome,
  surface,
  active,
  regionId,
  placement,
  port,
  seat = "tile",
  expanded,
  onFocus,
  companionOf,
  tabStrip,
  dropLeafId,
  warmPanels,
  children,
}: {
  chrome?: RegionChromeContract;
  surface: SurfaceInstance;
  active: boolean;
  regionId: RegionId;
  /** main (alone in main), split (a pane of a split) or rail (a right-rail tab). */
  placement: SurfacePlacement;
  port: LayoutPort;
  /** "header": alone in main, the row is seated in the app header instead. */
  seat?: "tile" | "header";
  /** Drawn in the expand (maximize) layer. */
  expanded?: boolean;
  onFocus: () => void;
  /** rail pair: this pane is the companion of that split (Swap and ×). */
  companionOf?: string;
  /** a work-area pane's tab strip, drawn above its row. */
  tabStrip?: ReactNode;
  /** this pane takes dropped tabs (its leaf id). */
  dropLeafId?: string;
  /** optional bounded keep-warm panels rendered in stable insertion order. */
  warmPanels?: readonly SurfaceFramePanel[];
  children?: ReactNode;
}) {
  const rowExtras = useTileRowExtras();
  const paneRow = seat === "tile" && dropLeafId !== undefined;
  // Without a chat of its own, Lens shows its first page in the chat's place.
  const chat = surface.presentation === "chat" || (surface.kind === "chat" && egregoreChatEnabled);
  const deco = useDecoTheme();
  const phone = usePhoneLayout();
  const quietRow = deco && !phone && paneRow && placement === "main" && !chat;
  const [dropZone, setDropZone] = useState<PaneDropZone | null>(null);
  // the body takes a tab only with intent. The pointer must rest
  // over the body (the centre zone) for TAB_DROP_DWELL_MS before its preview
  // shows and a drop there makes a tab; edges answer at once; the strip
  // (PaneTabStrip) takes drops directly.
  const centerArmed = useRef(false);
  const centerTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const disarmCenter = () => {
    if (centerTimer.current) clearTimeout(centerTimer.current);
    centerTimer.current = null;
    centerArmed.current = false;
  };
  const endDrag = () => {
    disarmCenter();
    setDropZone(null);
  };
  useEffect(() => {
    // A drag cancelled (Escape) or dropped elsewhere clears this pane's preview.
    const clear = () => {
      disarmCenter();
      setDropZone(null);
    };
    window.addEventListener("dragend", clear, true);
    return () => {
      window.removeEventListener("dragend", clear, true);
      disarmCenter();
    };
  }, []);
  const dropProps = dropLeafId
    ? {
        onDragOver: (event: DragEvent<HTMLElement>) => {
          if (!isPaneTabDrag(event.dataTransfer)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
          const zone = paneDropZoneAt(
            event.currentTarget.getBoundingClientRect(),
            event.clientX,
            event.clientY,
          );
          if (zone !== "center") {
            disarmCenter();
            if (zone !== dropZone) setDropZone(zone);
            return;
          }
          if (centerArmed.current) {
            if (dropZone !== "center") setDropZone("center");
            return;
          }
          // Passing over the body: no preview until the pointer rests.
          if (dropZone !== null) setDropZone(null);
          if (!centerTimer.current) {
            centerTimer.current = setTimeout(() => {
              centerTimer.current = null;
              centerArmed.current = true;
              setDropZone("center");
            }, TAB_DROP_DWELL_MS);
          }
        },
        onDragLeave: (event: DragEvent<HTMLElement>) => {
          if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
          endDrag();
        },
        onDrop: (event: DragEvent<HTMLElement>) => {
          const surfaceId = event.dataTransfer.getData(PANE_TAB_MIME);
          const zone = paneDropZoneAt(
            event.currentTarget.getBoundingClientRect(),
            event.clientX,
            event.clientY,
          );
          const armed = centerArmed.current;
          endDrag();
          if (!surfaceId) return;
          // A casual drop on the body changes nothing: the tab stays put.
          if (zone === "center" && !armed) return;
          event.preventDefault();
          port.moveTab?.(
            surfaceId,
            zone === "center"
              ? { kind: "tab", leafId: dropLeafId }
              : { kind: "split", leafId: dropLeafId, edge: zone },
          );
        },
      }
    : {};
  const handleMouseDownCapture = (event: ReactMouseEvent<HTMLElement>) => {
    const target = event.target;
    if (target instanceof Element && target.closest("[data-frame-general]")) return;
    onFocus();
  };
  // Alone in main (header seat) the body keeps the surface's declared inset.
  const bodyOffset =
    seat === "header" && regionId === "main" && mainSurfaceHeaderInset(surface) === "offset";
  // A pane that draws a row of its own starts at the top of its plate: the app
  // header draws nothing over it. That holds for a split centre (its title slot is
  // empty, the window controls live in the title bar) and for every large pane:
  // a large side pane has its row in the rail's strip, or there is no strip.
  // Only the lone under-header body in main sits beneath the floating app header.
  const underAppHeader =
    seat === "header" && regionId === "main" && !bodyOffset;
  return (
    <SurfaceFrame
      frameKey={surface.id}
      placement={placement}
      title={surface.title}
      defaultMark={<SurfaceMark surface={surface} />}
      seat={seat}
      underAppHeader={underAppHeader}
      companionControls={
        companionOf ? (
          <CompanionControls port={port} splitId={companionOf} surfaceId={surface.id} />
        ) : undefined
      }
      tabStrip={tabStrip}
      // An expanded pane keeps its corner capsule open at rest, so Restore is
      // always on screen and clickable, including after a reload restores the
      // expanded state with no pointer over the row.
      generalAlwaysVisible={expanded === true}
      // Work-area panes only: the rail keeps today's rows until story 5.
      identityFallback={paneRow ? rowExtras?.identityFallback?.(surface) : undefined}
      extraTools={paneRow ? rowExtras?.extraTools?.(surface) : undefined}
      quietRow={quietRow}
      beforeCapsule={paneRow ? rowExtras?.beforeCapsule?.(surface) : undefined}
      frameOverlay={
        dropZone ? (
          <div className="lens-pane-drop-zone" data-zone={dropZone} aria-hidden="true" />
        ) : undefined
      }
      data-pane-leaf={dropLeafId}
      {...dropProps}
      policy={(decl) =>
        surfaceFramePolicyFor({ port, surface, placement, decl, expanded })
      }
      className={cn(
        "lens-tile-frame",
        active && "lens-tile-frame-active",
      )}
      data-region-controls={chrome?.controls}
      data-surface-kind={surface.kind}
      tabIndex={-1}
      data-surface-id={surface.id}
      style={chrome?.styleVars as CSSProperties | undefined}
      onMouseDownCapture={handleMouseDownCapture}
      bodyClassName={cn(
        "lens-tile-frame-body",
        // The inset resolves from the surface's REGISTERED CONTRIBUTION
        // (single source of truth), never from threaded open-input state —
        // takeover seeds and rehydrated layouts can't drop it in transit.
        bodyOffset && "lens-header-offset",
      )}
      warmPanels={warmPanels}
    >
      {children}
    </SurfaceFrame>
  );
}
