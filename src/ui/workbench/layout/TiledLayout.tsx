import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { LayoutPort } from "@/ports";
import {
  appHeaderStyleVars,
  buildChromeContract,
  regionChromeForWorkbenchChrome,
  type RailContract,
} from "@/ui/workbench/contracts";
import { useRailShell } from "@/stores/workbench/railShell";
import { WORKBENCH_SURFACE_REVEALED } from "@/stores/workbench/layout/surfaceReveal";
import { RegionFrame } from "./RegionFrame";
import { RailRegion, type RenderRailPane } from "./RailRegion";
import { SplitHandle } from "./SplitHandle";
import { MaximizedSurfaceLayer } from "./MaximizedSurfaceLayer";
import { FloatingSurfaceLayer } from "./FloatingSurfaceLayer";
import { regionContainsSurface, type RenderSurface } from "./TiledRegion";
import "./tiling.css";

// Publish only DOM-derived live measurements. Contract builders consume these
// CSS variables by name; layout state stays structural.
// T-648: Batch all DOM reads before :root style writes and coalesce observer
// callbacks to one frame so resizing never forces an interleaved read-write-read reflow.
function usePublishRegionWidths(
  railRef: React.RefObject<HTMLDivElement | null>,
  sideRef: React.RefObject<HTMLDivElement | null>,
  showLeft: boolean,
  showRight: boolean,
) {
  useLayoutEffect(() => {
    if (typeof window === "undefined") return;
    const root = document.documentElement;
    let rafId: number | null = null;
    let lastRail: string | null = null;
    let lastSide: string | null = null;
    const write = () => {
      const railWidth =
        showLeft && railRef.current
          ? `${Math.round(railRef.current.getBoundingClientRect().width)}px`
          : "0px";
      const sideWidth =
        showRight && sideRef.current
          ? `${Math.round(sideRef.current.getBoundingClientRect().width)}px`
          : "0px";
      if (railWidth !== lastRail) {
        lastRail = railWidth;
        root.style.setProperty("--rail-panel-width-px", railWidth);
      }
      if (sideWidth !== lastSide) {
        lastSide = sideWidth;
        root.style.setProperty("--side-panel-width-px", sideWidth);
      }
    };
    const schedule = () => {
      if (rafId != null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        write();
      });
    };
    write();
    const observer = new ResizeObserver(schedule);
    if (railRef.current) observer.observe(railRef.current);
    if (sideRef.current) observer.observe(sideRef.current);
    window.addEventListener("resize", schedule);
    return () => {
      if (rafId != null) window.cancelAnimationFrame(rafId);
      observer.disconnect();
      window.removeEventListener("resize", schedule);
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
  railContract,
  renderRailPane,
}: {
  port: LayoutPort;
  renderSurface: RenderSurface;
  railContract?: RailContract | null;
  renderRailPane?: RenderRailPane;
}) {
  const { left, main, right, bottom } = port.state.regions;
  const showLeft = left.mode === "open" && railContract != null && renderRailPane != null;
  // Collapsible-spine rail: in "spine" mode the left region shrinks to the
  // icon spine's intrinsic width (no split handle — there's nothing to size).
  // Only applies while the projects rail is the active rail pane; takeover
  // rails (settings nav, action board) keep the sized region.
  const railShell = useRailShell();
  const spineOnly =
    showLeft &&
    railShell.mode === "spine" &&
    railShowsProjectsRail(railContract);
  const maximizedSurfaceId = port.state.maximized?.surfaceId;
  const mainHasMaximized =
    typeof maximizedSurfaceId === "string" &&
    regionContainsSurface(main, maximizedSurfaceId);
  const rightHasMaximized =
    typeof maximizedSurfaceId === "string" &&
    regionContainsSurface(right, maximizedSurfaceId);
  const bottomHasMaximized =
    typeof maximizedSurfaceId === "string" &&
    regionContainsSurface(bottom, maximizedSurfaceId);
  const maximizedMountedInRegion =
    mainHasMaximized || rightHasMaximized || bottomHasMaximized;
  const rightVisible = right.mode === "open" && right.tree != null;
  const bottomVisible = bottom.mode === "open" && bottom.tree != null;
  const showRight = rightVisible || rightHasMaximized;
  const showBottom = bottomVisible || bottomHasMaximized;

  const rootRef = useRef<HTMLDivElement>(null);
  const { activeSurfaceId, floating } = port.state;
  const [revealed, setRevealed] = useState<{ surfaceId: string } | null>(null);
  useLayoutEffect(() => {
    const reveal = (event: Event) => {
      const surfaceId: unknown = (event as CustomEvent<unknown>).detail;
      if (typeof surfaceId === "string" && surfaceId) setRevealed({ surfaceId });
    };
    window.addEventListener(WORKBENCH_SURFACE_REVEALED, reveal);
    return () => window.removeEventListener(WORKBENCH_SURFACE_REVEALED, reveal);
  }, []);
  useEffect(() => {
    if (!revealed) return;
    const expiry = window.setTimeout(() => setRevealed(null), 650);
    return () => window.clearTimeout(expiry);
  }, [revealed]);
  useLayoutEffect(() => {
    if (!revealed || revealed.surfaceId !== activeSurfaceId) return;
    // Expand leaves the region frame mounted under a second, visible copy.
    const root = revealed.surfaceId === maximizedSurfaceId
      ? rootRef.current?.querySelector(".lens-tile-maximized-layer")
      : rootRef.current;
    const frames = root?.querySelectorAll<HTMLElement>("[data-surface-frame][data-surface-id]");
    const frame = Array.from(frames ?? []).find((item) => item.dataset.surfaceId === revealed.surfaceId);
    if (!frame) return;
    frame.focus({ preventScroll: true });
    frame.setAttribute("data-surface-revealed", "");
    return () => frame.removeAttribute("data-surface-revealed");
  }, [activeSurfaceId, maximizedSurfaceId, revealed]);
  const previousFloating = useRef(floating);
  useLayoutEffect(() => {
    const wasFloating = previousFloating.current.some(item => item.ref.surfaceId === activeSurfaceId);
    const isFloating = floating.some(item => item.ref.surfaceId === activeSurfaceId);
    previousFloating.current = floating;
    if (wasFloating === isFloating) return;
    // A move remounts the pane. Put keyboard focus on its frame, leaving
    // terminal/editor input to an explicit focus inside the pane.
    const frames = rootRef.current?.querySelectorAll<HTMLElement>("[data-surface-frame][data-surface-id]");
    const moved = Array.from(frames ?? []).find(frame => frame.dataset.surfaceId === activeSurfaceId);
    moved?.focus({ preventScroll: true });
  }, [activeSurfaceId, floating]);

  const railRef = useRef<HTMLDivElement>(null);
  const sideRef = useRef<HTMLDivElement>(null);
  usePublishRegionWidths(railRef, sideRef, showLeft, rightVisible);
  // Memoized so chrome.header keeps a stable identity across non-layout
  // re-renders — it flows by reference through regionChromeForWorkbenchChrome
  // into every tiled surface's render context, where surfaceContractFor keys on
  // it. A fresh chrome here makes the memoized contract miss on every render.
  const chrome = useMemo(
    () => buildChromeContract({ layout: port.state }),
    [port.state],
  );
  const mainChrome = regionChromeForWorkbenchChrome(chrome, "main", "tile-frame");
  const rightChrome = regionChromeForWorkbenchChrome(chrome, "right", "tile-frame");
  const bottomChrome = regionChromeForWorkbenchChrome(chrome, "bottom", "tile-frame");

  return (
    <div
      ref={rootRef}
      className="lens-tiled-root"
      data-header-mode={chrome.header.mode}
      style={appHeaderStyleVars(chrome) as CSSProperties}
    >
      {showLeft ? (
        <>
          <div
            ref={railRef}
            className="lens-tiled-rail"
            data-lens-slot="rail"
            data-region="left"
            data-rail-mode={spineOnly ? "spine" : "expanded"}
            style={{
              flex: spineOnly ? "0 0 auto" : `0 0 ${left.size * 100}%`,
            }}
          >
            <RailRegion
              contract={railContract}
              renderPane={renderRailPane}
            />
          </div>
          {spineOnly ? null : (
            <SplitHandle axis="row" onResizeRatio={(r) => port.resizeRegion("left", r)} />
          )}
        </>
      ) : null}

      <div
        className="lens-tiled-content"
        data-has-maximized={maximizedMountedInRegion ? "true" : undefined}
      >
        <div className="lens-tiled-content-row">
          <div className="lens-tiled-main" style={{ flex: "1 1 0%" }}>
            <RegionFrame
              chrome={mainChrome}
              header={chrome.header}
              region={main}
              port={port}
              renderSurface={renderSurface}
            />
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
                data-lens-slot="side"
                data-region="right-wrap"
                style={{ flex: `0 0 ${right.size * 100}%` }}
              >
                <RegionFrame
                  chrome={rightChrome}
                  header={chrome.header}
                  region={right}
                  port={port}
                  renderSurface={renderSurface}
                />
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
              <RegionFrame
                chrome={bottomChrome}
                header={chrome.header}
                region={bottom}
                port={port}
                renderSurface={renderSurface}
              />
            </div>
          </>
        ) : null}

        {maximizedMountedInRegion ? null : (
          <MaximizedSurfaceLayer
            chrome={chrome}
            port={port}
            renderSurface={renderSurface}
          />
        )}
      </div>

      <FloatingSurfaceLayer
        chrome={chrome}
        port={port}
        renderSurface={renderSurface}
      />
    </div>
  );
}

function railShowsProjectsRail(contract: RailContract): boolean {
  const composition = contract.composition;
  if (composition.kind === "single") {
    return composition.pane.contributionId === "projects";
  }
  if (composition.kind === "tabs") {
    const active =
      composition.panes.find(
        (pane) => (pane.paneId ?? pane.surfaceId) === composition.activePaneId,
      ) ?? composition.panes[0];
    return active?.contributionId === "projects";
  }
  return false;
}
