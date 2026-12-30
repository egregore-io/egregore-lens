import {
  type MouseEvent as ReactMouseEvent,
  type CSSProperties,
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
import { useQuietLayout } from "@/lib/lensTheme";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { useRailShell } from "@/stores/workbench/railShell";
import { useCanTakeWholeScreen } from "@/ui/workbench/wholeScreen";
import { CompanionControls } from "@/ui/workbench/frame/CompanionControls";
import { useTileRowExtras } from "@/ui/workbench/frame/tileRowExtras";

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
  /** The pane's own id, for a tab that is put down on it. */
  dropLeafId?: string;
  /** optional bounded keep-warm panels rendered in stable insertion order. */
  warmPanels?: readonly SurfaceFramePanel[];
  children?: ReactNode;
}) {
  const rowExtras = useTileRowExtras();
  const paneRow = seat === "tile" && dropLeafId !== undefined;
  // Without a chat of its own, Lens shows its first page in the chat's place.
  const chat = surface.presentation === "chat" || (surface.kind === "chat" && egregoreChatEnabled);
  const deco = useQuietLayout();
  const phone = usePhoneLayout();
  const railShell = useRailShell();
  const wholeScreenEligible = useCanTakeWholeScreen(surface);
  const wholeScreen =
    expanded === true &&
    !phone &&
    railShell.narrow !== true &&
    wholeScreenEligible;
  const quietRow = deco && !phone && paneRow && placement === "main" && !chat;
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
      wholeScreen={wholeScreen}
      // Work-area panes only: the rail keeps today's rows until story 5.
      identityFallback={paneRow ? rowExtras?.identityFallback?.(surface) : undefined}
      extraTools={paneRow ? rowExtras?.extraTools?.(surface) : undefined}
      quietRow={quietRow}
      beforeCapsule={paneRow ? rowExtras?.beforeCapsule?.(surface) : undefined}
      data-pane-leaf={dropLeafId}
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
