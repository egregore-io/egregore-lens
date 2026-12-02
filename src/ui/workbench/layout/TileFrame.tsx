import type {
  MouseEvent as ReactMouseEvent,
  CSSProperties,
  ReactNode,
} from "react";
import type { LayoutPort } from "@/ports";
import type { RegionChromeContract } from "@/ui/workbench/contracts";
import type { RegionId, SurfaceInstance } from "@/ui/workbench/protocol";
import { mainSurfaceHeaderInset } from "@/ui/workbench/protocol";
import { SurfaceFrame } from "@/ui/workbench/frame/SurfaceFrame";
import { SurfaceMark } from "@/ui/workbench/frame/SurfaceMark";
import { surfaceFramePolicyFor } from "@/ui/workbench/frame/surfaceFrameLayout";
import type { SurfacePlacement } from "@/ui/workbench/frame/surfaceHeader";
import { cn } from "@/lib/utils";
import { CompanionControls } from "@/ui/workbench/frame/CompanionControls";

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
  /** v23 rail pair: this pane is the companion of that split (Swap and ×). */
  companionOf?: string;
  children: ReactNode;
}) {
  const handleMouseDownCapture = (event: ReactMouseEvent<HTMLElement>) => {
    const target = event.target;
    if (target instanceof Element && target.closest("[data-frame-general]")) return;
    onFocus();
  };
  // Alone in main (header seat) the body keeps the surface's declared inset.
  const bodyOffset =
    seat === "header" && regionId === "main" && mainSurfaceHeaderInset(surface) === "offset";
  // The expand layer draws its own row under the app header and must clear
  // it. A pane of a split in main no longer does (gate 1 fix 3): the app
  // header draws nothing over a split centre (its title slot is empty and the
  // window controls live in the title bar), so the tile's row starts at the
  // top of the plate instead of under an empty band.
  const frameOffset = seat === "tile" && expanded === true;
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
      policy={(decl) =>
        surfaceFramePolicyFor({ port, surface, placement, decl, expanded })
      }
      className={cn(
        "lens-tile-frame",
        active && "lens-tile-frame-active",
        // A pane of a split in main draws its own row: the whole frame sits
        // under the app header, so the row stays visible.
        frameOffset && "lens-header-offset",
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
    >
      {children}
    </SurfaceFrame>
  );
}
