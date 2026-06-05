import { useEffect, useRef, type ReactNode } from "react";
import type { LayoutPort } from "@/ports";
import { RegionFrame } from "./RegionFrame";
import { SplitHandle } from "./SplitHandle";
import { MaximizedSurfaceLayer } from "./MaximizedSurfaceLayer";
import { FloatingSurfaceLayer } from "./FloatingSurfaceLayer";
import type { RenderSurface } from "./TiledRegion";
import "./tiling.css";

// Publish the live rail/side pixel widths to the document root so the absolute
// header overlay (AppHeader) can align its zones to the tiled panel boundaries,
// the same CSS-var contract the legacy slot renderer used.
function usePublishRegionWidths(
  railRef: React.RefObject<HTMLDivElement | null>,
  sideRef: React.RefObject<HTMLDivElement | null>,
  showLeft: boolean,
  showRight: boolean,
) {
  useEffect(() => {
    if (typeof window === "undefined") return;
    const root = document.documentElement;
    const write = () => {
      root.style.setProperty(
        "--rail-panel-width-px",
        showLeft && railRef.current
          ? `${Math.round(railRef.current.getBoundingClientRect().width)}px`
          : "0px",
      );
      root.style.setProperty(
        "--side-panel-width-px",
        showRight && sideRef.current
          ? `${Math.round(sideRef.current.getBoundingClientRect().width)}px`
          : "0px",
      );
    };
    write();
    const observer = new ResizeObserver(write);
    if (railRef.current) observer.observe(railRef.current);
    if (sideRef.current) observer.observe(sideRef.current);
    window.addEventListener("resize", write);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", write);
    };
  }, [railRef, sideRef, showLeft, showRight]);
}

// Shared region layout for the tiling multiplexer. Left is a rail (no tile tree
// in the first pass); main/right/bottom are real tiled regions. Bottom is a
// genuine drawer ROW that pushes main/right up (not an overlay). The maximized
// surface layer is bounded to the content area (everything right of the left
// rail), so maximizing stops at the left pane unless the left rail is closed.
//
// Used by both TiledWorkbench (real left rail + LayoutPort) and the browser
// smoke harness (placeholder left rail), so the smoke validates the real shape.
export function TiledLayout({
  port,
  renderSurface,
  leftRail,
}: {
  port: LayoutPort;
  renderSurface: RenderSurface;
  leftRail?: ReactNode;
}) {
  const { left, main, right, bottom } = port.state.regions;
  const showLeft = left.mode === "open" && leftRail != null;
  const showRight = right.mode === "open" && right.tree != null;
  const showBottom = bottom.mode === "open" && bottom.tree != null;

  const railRef = useRef<HTMLDivElement>(null);
  const sideRef = useRef<HTMLDivElement>(null);
  usePublishRegionWidths(railRef, sideRef, showLeft, showRight);

  return (
    <div className="lens-tiled-root">
      {showLeft ? (
        <>
          <div
            ref={railRef}
            className="lens-tiled-rail"
            data-lens-slot="rail"
            data-region="left"
            style={{ flex: `0 0 ${left.size * 100}%` }}
          >
            {leftRail}
          </div>
          <SplitHandle axis="row" onResizeRatio={(r) => port.resizeRegion("left", r)} />
        </>
      ) : null}

      <div className="lens-tiled-content">
        <div className="lens-tiled-content-row">
          <div className="lens-tiled-main" style={{ flex: "1 1 0%" }}>
            <RegionFrame region={main} port={port} renderSurface={renderSurface} />
          </div>
          {showRight ? (
            <>
              <SplitHandle
                axis="row"
                onResizeRatio={(r) => port.resizeRegion("right", 1 - r)}
              />
              <div
                ref={sideRef}
                className="lens-tiled-side"
                data-region="right-wrap"
                style={{ flex: `0 0 ${right.size * 100}%` }}
              >
                <RegionFrame region={right} port={port} renderSurface={renderSurface} />
              </div>
            </>
          ) : null}
        </div>

        {showBottom ? (
          <>
            <SplitHandle
              axis="column"
              onResizeRatio={(r) => port.resizeRegion("bottom", 1 - r)}
            />
            <div
              className="lens-tiled-dock"
              data-region="bottom-wrap"
              style={{ flex: `0 0 ${bottom.size * 100}%` }}
            >
              <RegionFrame region={bottom} port={port} renderSurface={renderSurface} />
            </div>
          </>
        ) : null}

        <MaximizedSurfaceLayer port={port} renderSurface={renderSurface} />
      </div>

      <FloatingSurfaceLayer port={port} renderSurface={renderSurface} />
    </div>
  );
}
