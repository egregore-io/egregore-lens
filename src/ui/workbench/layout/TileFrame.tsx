import { ChromeActionButton } from "./ChromeActionButton";
import { SurfaceTitleBar } from "./SurfaceTitleBar";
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
  Rows2,
  X,
  PictureInPicture2,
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
  onFloat?: () => void;
  /** Float as an in-window overlay. Always available for non-locked surfaces. */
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
      <SurfaceTitleBar
        className="lens-tile-frame-chrome"
        spacer={compactChrome || surface.ownsHeader}
        spacerClassName="lens-tile-frame-title-spacer"
        titleClassName="lens-tile-frame-title"
        titleContent={surface.title}
        titleText={surface.title}
        actionsClassName="lens-tile-frame-actions"
        actions={
          <>
            {onSplit ? (
              <>
                <ChromeActionButton
                  icon={Columns2}
                  label="Split right"
                  dataTestId="tile-split-right"
                  onClick={() => onSplit("row")}
                />
                <ChromeActionButton
                  icon={Rows2}
                  label="Split down"
                  dataTestId="tile-split-down"
                  onClick={() => onSplit("column")}
                />
              </>
            ) : null}
            {onRestore ? (
              <ChromeActionButton
                icon={Minimize2}
                label={`Restore ${surface.title}`}
                title="Restore surface"
                dataTestId="tile-restore"
                onClick={onRestore}
              />
            ) : onMaximize ? (
              <ChromeActionButton
                icon={Maximize2}
                label={`Maximize ${surface.title}`}
                title="Maximize surface"
                dataTestId="tile-maximize"
                onClick={onMaximize}
              />
            ) : null}
            {onFloat && canClose ? (
              <ChromeActionButton
                icon={PictureInPicture2}
                label={`Float ${surface.title}`}
                title="Float surface"
                onClick={onFloat}
              />
            ) : null}
            {onDetach ? (
              <ChromeActionButton
                icon={ExternalLink}
                label={`Detach ${surface.title} to a window`}
                title="Detach to a window"
                onClick={onDetach}
              />
            ) : null}
            {canClose ? (
              <ChromeActionButton
                icon={X}
                label={`Close ${surface.title}`}
                title="Close surface"
                close
                dataTestId="tile-close"
                onClick={onClose}
              />
            ) : (
              <span
                className="lens-tile-frame-lock"
                title="Locked surface"
                aria-hidden="true"
              >
                <Lock className="lens-layout-control-icon" />
              </span>
            )}
          </>
        }
      />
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
