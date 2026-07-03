import type {
  MouseEvent as ReactMouseEvent,
  CSSProperties,
  ReactNode,
} from "react";
import {
  Columns2,
  ExternalLink,
  Lock,
  Maximize2,
  Minimize2,
  PictureInPicture2,
  Rows2,
  X,
} from "lucide-react";
import type { RegionChromeContract } from "@/ui/workbench/contracts";
import type { RegionId, SurfaceInstance, TileDirection } from "@/ui/workbench/protocol";
import { mainSurfaceHeaderInset } from "@/ui/workbench/protocol";
import { cn } from "@/lib/utils";

// Generic chrome around a single mounted surface. It knows nothing about the
// surface's feature internals; it renders title, active state, split/close
// affordances, and a locked indicator driven only by the surface close policy.
export function TileFrame({
  chrome,
  surface,
  active,
  regionId,
  onFocus,
  onClose,
  onDetach,
  onFloat,
  onSplit,
  onMaximize,
  onRestore,
  compactChrome = false,
  children,
}: {
  chrome?: RegionChromeContract;
  surface: SurfaceInstance;
  active: boolean;
  regionId: RegionId;
  onFocus: () => void;
  onClose: () => void;
  /** Detach to a real OS window. Rendered only when provided (i.e. surface.detachable). */
  onDetach?: () => void;
  /** Float as an in-window overlay. Always available for non-locked surfaces. */
  onFloat?: () => void;
  /** Omitted when splitting would violate the surface's region claim. */
  onSplit?: (direction: TileDirection) => void;
  onMaximize?: () => void;
  onRestore?: () => void;
  compactChrome?: boolean;
  children: ReactNode;
}) {
  const canClose = surface.closePolicy !== "locked";
  const handleMouseDownCapture = (event: ReactMouseEvent<HTMLElement>) => {
    const target = event.target;
    if (
      target instanceof Element &&
      target.closest(".lens-tile-frame-actions")
    ) {
      return;
    }
    onFocus();
  };
  return (
    <section
      className={cn("lens-tile-frame", active && "lens-tile-frame-active")}
      data-region-controls={chrome?.controls}
      data-surface-kind={surface.kind}
      data-surface-id={surface.id}
      style={chrome?.styleVars as CSSProperties | undefined}
      onMouseDownCapture={handleMouseDownCapture}
    >
      <header className="lens-tile-frame-chrome">
        {compactChrome ? (
          <span className="lens-tile-frame-title-spacer" aria-hidden="true" />
        ) : (
          <span className="lens-tile-frame-title" title={surface.title}>
            {surface.title}
          </span>
        )}
        <div className="lens-tile-frame-actions">
          {onSplit ? (
            <>
              <button
                type="button"
                className="lens-tile-frame-action"
                title="Split right"
                aria-label="Split right"
                data-testid="tile-split-right"
                onClick={() => onSplit("row")}
              >
                <Columns2 className="lens-layout-action-icon" />
              </button>
              <button
                type="button"
                className="lens-tile-frame-action"
                title="Split down"
                aria-label="Split down"
                data-testid="tile-split-down"
                onClick={() => onSplit("column")}
              >
                <Rows2 className="lens-layout-action-icon" />
              </button>
            </>
          ) : null}
          {onRestore ? (
            <button
              type="button"
              className="lens-tile-frame-action"
              title="Restore surface"
              aria-label={`Restore ${surface.title}`}
              data-testid="tile-restore"
              onClick={onRestore}
            >
              <Minimize2 className="lens-layout-action-icon" />
            </button>
          ) : onMaximize ? (
            <button
              type="button"
              className="lens-tile-frame-action"
              title="Maximize surface"
              aria-label={`Maximize ${surface.title}`}
              data-testid="tile-maximize"
              onClick={onMaximize}
            >
              <Maximize2 className="lens-layout-action-icon" />
            </button>
          ) : null}
          {onFloat && canClose ? (
            <button
              type="button"
              className="lens-tile-frame-action"
              title="Float surface"
              aria-label={`Float ${surface.title}`}
              onClick={onFloat}
            >
              <PictureInPicture2 className="lens-layout-action-icon" />
            </button>
          ) : null}
          {onDetach ? (
            <button
              type="button"
              className="lens-tile-frame-action"
              title="Detach to a window"
              aria-label={`Detach ${surface.title} to a window`}
              onClick={onDetach}
            >
              <ExternalLink className="lens-layout-action-icon" />
            </button>
          ) : null}
          {canClose ? (
            <button
              type="button"
              className="lens-tile-frame-action lens-tile-frame-action-close"
              title="Close surface"
              aria-label={`Close ${surface.title}`}
              data-testid="tile-close"
              onClick={onClose}
            >
              <X className="lens-layout-action-icon" />
            </button>
          ) : (
            <span
              className="lens-tile-frame-lock"
              title="Locked surface"
              aria-hidden="true"
            >
              <Lock className="lens-layout-control-icon" />
            </span>
          )}
        </div>
      </header>
      <div
        className={cn(
          "lens-tile-frame-body",
          // The inset resolves from the surface's REGISTERED CONTRIBUTION
          // (single source of truth), never from threaded open-input state —
          // takeover seeds and rehydrated layouts can't drop it in transit.
          regionId === "main" &&
            mainSurfaceHeaderInset(surface) === "offset" &&
            "lens-header-offset",
        )}
      >
        {children}
      </div>
    </section>
  );
}
