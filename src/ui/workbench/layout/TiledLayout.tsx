import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { LayoutPort } from "@/ports";
import { isBesideWholeScreen, surfaceIdsInTree, wholeScreenRightSizeKey } from "@/ui/workbench/protocol";
import {
  canTakeWholeScreen,
  parseWholeScreenRightSurfaceTabId,
  resolveWholeScreenRightSelection,
  useSurfaceRightState,
  useSurfaceRightTabs,
  useWholeScreenSlotsStore,
  wholeScreenRightSurfaceTabId,
  WholeScreenRightTarget,
} from "@/ui/workbench/wholeScreen";
import {
  LENS_CONTRACT_HEADER_INSET_VAR,
  buildChromeContract,
  regionChromeForWorkbenchChrome,
  type RailContract,
} from "@/ui/workbench/contracts";
import { closeRailPeek, onceRailStill, useRailShell } from "@/stores/workbench/railShell";
import { PhoneDrawerPlaces } from "./PhoneDrawerPlaces";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import {
  WORKBENCH_SURFACE_OPEN_REQUESTED,
  WORKBENCH_SURFACE_REVEALED,
  type SurfaceOpenRequest,
} from "@/stores/workbench/layout/surfaceReveal";
import { useQuietLayout } from "@/lib/lensTheme";
import { bindRailEscapeDismissal } from "@/ui/workbench/overlays/escapeCoordinator";
import { workbenchShortcutOwner } from "@/ui/workbench/overlays/workbenchShortcutOwner";
import { NARROW_RIGHT_RAIL_HIDE_REQUESTED, setNarrowRightRailStashed } from "@/stores/workbench/layout/narrowRightRail";
import { setWholeScreenRailOwner } from "@/stores/workbench/layout/wholeScreenRail";
import { closePhoneFilesDrawer, setPhoneFilesDrawer, usePhoneFilesDrawer } from "@/stores/workbench/layout/phoneFilesDrawer";
import { PhoneFilesGrip } from "./PhoneFilesGrip";
import { PhoneDrawerContext } from "./PhoneDrawerContext";
import { registerTitlebarSlot } from "@/ui/workbench/chrome/titlebarSlots";
import { RegionFrame } from "./RegionFrame";
import { RailRegion, type RenderRailPane } from "./RailRegion";
import { GrownPaneEdge, TAKES_THE_CENTRE } from "./GrownPaneEdge";
import { SplitHandle } from "./SplitHandle";
import { SharedBar } from "./SharedBar";
import { SideMotion } from "./SideMotion";
import { followEdge, isDrawingHeld } from "./edgeMoves";
import { FloatingSurfaceLayer } from "./FloatingSurfaceLayer";
import { TileFrame } from "./TileFrame";
import { useGrowsInPlace, useRoomToGrow } from "@/ui/workbench/frame/useGrowsInPlace";
import { useSurfacePreferredRailShare } from "@/ui/workbench/frame/surfaceHeader";
import { surfaceForDisplay } from "@/ui/workbench/surfaces/surfaceForDisplay";
import { regionContainsSurface, type RenderSurface } from "./TiledRegion";
import { RegionErrorBoundary } from "./RegionErrorBoundary";
import { SurfaceVisibilityProvider } from "./surfaceVisibility";
import { watchTabs } from "./tabInHand";
import { startBeat } from "@/ui/design/motion/beat";
import { watchDetails } from "@/ui/design/motion/watchDetails";
import { WarmTabRegistryProvider } from "./warmTabs";
import "./tiling.css";
import "./plates.css";
import {
  isPanelDragActive,
  isWindowResizeActive,
  subscribeLayoutResizeActive,
  subscribeMovementActive,
} from "@/ui/workbench/routing/panelDragSignals";
import { BesideSurface } from "@/ui/workbench/surfaces/lookedAt";
import { applyLastSideWidthToElement, publishRegionWidths } from "./regionWidthVars";

// Publish only DOM-derived live measurements. Contract builders consume these
// CSS variables by name; layout state stays structural.
// Batch all DOM reads before scoped style writes and coalesce observer
// callbacks to one frame so resizing never forces an interleaved read-write-read reflow.
function usePublishRegionWidths(
  rootRef: React.RefObject<HTMLDivElement | null>,
  railRef: React.RefObject<HTMLDivElement | null>,
  sideRef: React.RefObject<HTMLDivElement | null>,
  showLeft: boolean,
  showRight: boolean,
  shownInSide: string | null,
) {
  // Before the page is painted: a movement of the side measures with these widths.
  useLayoutEffect(() => {
    if (typeof window === "undefined") return;
    let rafId: number | null = null;
    let cachedGap: number | null = null;
    const write = () => {
      // In the middle of a change React has taken its marks off for a moment; the plates stand there all the same.
      const rail = railRef.current ?? rootRef.current?.querySelector<HTMLElement>(":scope > .lens-tiled-rail") ?? null;
      const side = sideRef.current ?? rootRef.current?.querySelector<HTMLElement>(".lens-tiled-side:not([data-leaves])") ?? null;
      // plates: the header's edge slots must reach the CENTRE plate, so
      // publish the distance from the workbench edge to the inner edge of the
      // gap beside each rail (stage padding + plate + gap), not the plate's
      // own width. Without plates the two are the same number.
      const rootRect = rail?.parentElement?.getBoundingClientRect()
        ?? side?.closest(".lens-tiled-root")?.getBoundingClientRect()
        ?? null;
      if (cachedGap === null && rootRect) {
        cachedGap = plateGapPx(rail ?? side);
      }
      const gap = cachedGap ?? 0;
      const railBox = showLeft && rail ? rail.getBoundingClientRect() : null;
      // A theme may put the rail on the right: then the side ends where it begins.
      const railRight = railBox !== null && railBox.width > 0 && railBox.left - (rootRect?.left ?? 0) > railBox.width;
      const railWidth = railBox
        ? `${Math.round(railRight ? (rootRect?.right ?? 0) - railBox.left : railBox.right - (rootRect?.left ?? 0) + gap)}px`
        : "0px";
      // A pane growing in place carries its tab strip with it.
      const sideExtent = side?.querySelector("[data-in-place]") ?? side;
      const sideRight = railRight ? railBox.left : rootRect?.right ?? 0;
      // Over the whole centre there is no gap left of it to reach across, and
      // an in-place compositor slide must not pull the tab strip right of the edge.
      const room = sideExtent?.closest(".lens-tiled-content")?.getBoundingClientRect().left ?? -Infinity;
      const inPlace = Boolean(sideExtent?.hasAttribute("data-in-place"));
      const sideWidth =
        showRight && sideExtent
          ? `${Math.round(
              sideRight -
                (inPlace && Number.isFinite(room)
                  ? room
                  : Math.max(room, sideExtent.getBoundingClientRect().left - gap)),
            )}px`
          : "0px";
      // Track per-element writes so a newly mounted .lens-app-header or side
      // element still receives the current CSS variables when widths match.
      publishRegionWidths(
        railWidth,
        sideWidth,
        rootRef.current ?? rail ?? side,
        // Everything on the right side inherits it: told at each step of a drag, all of it would get new
        // styles each time. It is told once, when the edge is let go.
        isPanelDragActive() ? null : side,
      );
    };
    let forget = () => {};
    let pendingAfterResize = false;
    const schedule = () => {
      // An edge that is dragged says itself where it is.
      if (isWindowResizeActive() || isPanelDragActive()) {
        pendingAfterResize = true;
        return;
      }
      if (rafId != null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        // The side is on its way: it would be measured where it is for a moment. It is asked again at the end.
        if (isDrawingHeld()) return;
        forget();
        forget = onceRailStill(write);
      });
    };
    const unsubResize = subscribeLayoutResizeActive((active) => {
      if (!active && pendingAfterResize) {
        pendingAfterResize = false;
        cachedGap = null;
        schedule();
      }
    });
    const unsubMovement = subscribeMovementActive((active) => {
      if (!active) {
        schedule();
      }
    });
    const onResize = () => {
      cachedGap = null;
      schedule();
    };
    schedule();
    const unfollow = followEdge("place", write);
    if (typeof ResizeObserver === "undefined") {
      return () => {
        unsubResize();
        unsubMovement();
        unfollow();
        forget();
      if (rafId != null) window.cancelAnimationFrame(rafId);
      };
    }
    const observer = new ResizeObserver(() => {
      // While a pane moves, its tab strip is on the same picture, not the next.
      if (sideRef.current?.closest<HTMLElement>(".lens-tiled-content")?.dataset.sideMotion) write();
      else schedule();
    });
    if (railRef.current) observer.observe(railRef.current);
    if (sideRef.current) {
      observer.observe(sideRef.current);
      for (const slot of sideRef.current.querySelectorAll(".lens-tile-slot")) observer.observe(slot);
    }
    window.addEventListener("resize", onResize);
    return () => {
      unsubResize();
      unsubMovement();
      unfollow();
      forget();
      if (rafId != null) window.cancelAnimationFrame(rafId);
      observer.disconnect();
      window.removeEventListener("resize", onResize);
    };
  }, [rootRef, railRef, sideRef, showLeft, showRight, shownInSide]);
}

function plateGapPx(element: Element | null): number {
  if (!element || typeof window === "undefined") return 0;
  const raw = window.getComputedStyle(element).getPropertyValue("--lens-plate-gap");
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) ? value : 0;
}

const SETTINGS_COMPACT_NAV_QUERY = "(max-width: 899px)";

function useSettingsNavCompact(enabled: boolean): boolean {
  const [compact, setCompact] = useState(() => {
    if (!enabled || typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return false;
    }
    try {
      return window.matchMedia(SETTINGS_COMPACT_NAV_QUERY).matches;
    } catch {
      return false;
    }
  });

  useEffect(() => {
    if (!enabled) {
      setCompact(false);
      return;
    }
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    let query: MediaQueryList;
    try {
      query = window.matchMedia(SETTINGS_COMPACT_NAV_QUERY);
    } catch {
      return;
    }
    setCompact(query.matches);
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onChange = () => {
      // Yield one macrotask after matchMedia change so phoneViewport's
      // attribute toggle settles before React remounts layout chrome.
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        setCompact(query.matches);
      }, 0);
    };
    const cleanupTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    if (typeof query.addEventListener === "function") {
      query.addEventListener("change", onChange);
      return () => {
        cleanupTimer();
        query.removeEventListener("change", onChange);
      };
    }
    query.addListener?.(onChange);
    return () => {
      cleanupTimer();
      query.removeListener?.(onChange);
    };
  }, [enabled]);

  return compact;
}

// Shared region layout for the tiling multiplexer. Left is a rail (no tile tree
// in the first pass); main/right/bottom are real tiled regions. Bottom is a
// genuine drawer ROW that pushes main/right up (not an overlay). An expanded
// surface is promoted in place via `.lens-tile-maximized-layer`, bounded to
// the content area (everything right of the left rail), so maximizing stops at
// the left pane unless the left rail is closed.
//
// Used by both TiledWorkbench (real left rail + LayoutPort) and the browser
// smoke harness (placeholder left rail), so the smoke validates the real shape.
export function TiledLayout({
  port,
  renderSurface,
  railContract: givenRail,
  renderRailPane,
}: {
  port: LayoutPort;
  renderSurface: RenderSurface;
  railContract?: RailContract | null;
  renderRailPane?: RenderRailPane;
}) {
  const { left, main, right, bottom } = port.state.regions;
  const phone = usePhoneLayout();
  // In the theme whose rail has a half for the open window, the settings stand in that half:
  // the rail itself stays where it is. On a phone the rail also brings the signs at the bottom.
  const deco = useQuietLayout();
  const settingsAsked = givenRail != null && railShowsSettingsNav(givenRail);
  const railContract = useMemo(
    () => ((deco || phone) && settingsAsked && givenRail ? withProjectsRail(givenRail) : givenRail),
    [deco, phone, settingsAsked, givenRail],
  );
  const showLeft = left.mode === "open" && railContract != null && renderRailPane != null;
  // Collapsible-spine rail: in "spine" mode the left region shrinks to the
  // icon spine's intrinsic width (no split handle — there's nothing to size).
  // Only applies while the projects rail is the active rail pane; takeover
  // rails (settings nav, action board) keep the sized region.
  const railShell = useRailShell();
  const isSettingsNav =
    railContract != null && railShowsSettingsNav(railContract);
  const settingsNavCompact = useSettingsNavCompact(isSettingsNav);
  const settingsBringList = deco && isSettingsNav;
  // Below 900px, Settings moves its section switcher to an in-page top bar so
  // the content plate gets full width instead of an overlay rail covering it.
  const renderLeftRail = showLeft && !settingsBringList && !(isSettingsNav && settingsNavCompact);
  const spineOnly =
    renderLeftRail &&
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
  const hasMaximized =
    mainHasMaximized || rightHasMaximized || bottomHasMaximized;
  const slotsStore = useWholeScreenSlotsStore();
  const maximizedSurface =
    typeof maximizedSurfaceId === "string"
      ? port.state.surfaces[maximizedSurfaceId]
      : undefined;
  const wholeScreenOwnerId =
    slotsStore != null &&
    !phone &&
    railShell.narrow !== true &&
    hasMaximized &&
    !bottomHasMaximized &&
    maximizedSurface &&
    canTakeWholeScreen(maximizedSurface)
      ? maximizedSurface.id
      : null;
  const wholeScreenOwnRightTabs = useSurfaceRightTabs(wholeScreenOwnerId);
  const wholeScreenRightState = useSurfaceRightState(wholeScreenOwnerId);
  const wholeScreenDockedIds = useMemo(() => {
    if (!wholeScreenOwnerId) return [] as string[];
    const ids = port.state.maximized?.wholeScreenRestore?.dockedRightSurfaceIds ?? [];
    return ids.filter((id) => Boolean(port.state.surfaces[id]));
  }, [port.state.maximized?.wholeScreenRestore?.dockedRightSurfaceIds, port.state.surfaces, wholeScreenOwnerId]);
  const wholeScreenDockedSurfaces = useMemo(
    () =>
      wholeScreenDockedIds
        .map((id) => surfaceForDisplay(port.state.surfaces[id]))
        .filter((surface): surface is NonNullable<typeof surface> => Boolean(surface)),
    [port.state.surfaces, wholeScreenDockedIds],
  );
  const wholeScreenDockedInspector = useMemo(
    () => wholeScreenDockedSurfaces.find((surface) => surface.presentation === "inspector") ?? null,
    [wholeScreenDockedSurfaces],
  );
  const wholeScreenDockedTabIds = useMemo(
    () =>
      wholeScreenDockedSurfaces
        .filter((surface) => surface.presentation !== "inspector")
        .map((surface) => surface.id),
    [wholeScreenDockedSurfaces],
  );
  const wholeScreenRightSelection = useMemo(
    () =>
      wholeScreenOwnerId
        ? resolveWholeScreenRightSelection(
            wholeScreenOwnRightTabs,
            wholeScreenRightState,
            wholeScreenDockedTabIds,
            wholeScreenDockedInspector?.id ?? null,
          )
        : ({ kind: "none" } as const),
    [
      wholeScreenDockedInspector?.id,
      wholeScreenDockedTabIds,
      wholeScreenOwnRightTabs,
      wholeScreenOwnerId,
      wholeScreenRightState,
    ],
  );
  const wholeScreenRightOpen = Boolean(
    wholeScreenOwnerId &&
      wholeScreenRightState.open &&
      wholeScreenRightSelection.kind !== "none",
  );
  useLayoutEffect(() => {
    if (!slotsStore || !wholeScreenOwnerId) return;
    const activeSurfaceId = parseWholeScreenRightSurfaceTabId(
      wholeScreenRightState.activeTabId,
    );
    const activeSurfaceClosed =
      activeSurfaceId !== null && !wholeScreenDockedIds.includes(activeSurfaceId);
    if (!wholeScreenRightOpen && !activeSurfaceClosed) return;
    const resolvedTabId =
      wholeScreenRightSelection.kind === "own"
        ? wholeScreenRightSelection.tabId
        : wholeScreenRightSelection.kind === "surface"
          ? wholeScreenRightSurfaceTabId(wholeScreenRightSelection.surfaceId)
          : null;
    if (wholeScreenRightState.activeTabId !== resolvedTabId) {
      slotsStore.reconcileRightActiveTab(wholeScreenOwnerId, resolvedTabId);
    }
  }, [
    slotsStore,
    wholeScreenDockedIds,
    wholeScreenOwnerId,
    wholeScreenRightOpen,
    wholeScreenRightSelection,
    wholeScreenRightState.activeTabId,
  ]);
  useLayoutEffect(() => {
    setWholeScreenRailOwner(wholeScreenOwnerId);
    return () => setWholeScreenRailOwner(null);
  }, [wholeScreenOwnerId]);
  // What is docked during a whole screen is shown at once, also when its rail was closed.
  useLayoutEffect(() => {
    if (!slotsStore || !wholeScreenOwnerId) return;
    const onOpenRequested = (event: Event) => {
      const id = (event as CustomEvent<SurfaceOpenRequest>).detail?.surfaceId;
      const state = port.getState ? port.getState() : port.state;
      if (id && isBesideWholeScreen(state, id)) slotsStore.openRightSurface(wholeScreenOwnerId, id);
    };
    window.addEventListener(WORKBENCH_SURFACE_OPEN_REQUESTED, onOpenRequested);
    return () => window.removeEventListener(WORKBENCH_SURFACE_OPEN_REQUESTED, onOpenRequested);
  }, [port, slotsStore, wholeScreenOwnerId]);
  const wholeScreenRightSize = useMemo(() => {
    if (!wholeScreenOwnerId || !maximizedSurface) return right.size;
    const saved = right.kindSizes?.[wholeScreenRightSizeKey(maximizedSurface)];
    return typeof saved === "number" && Number.isFinite(saved) ? saved : right.size;
  }, [maximizedSurface, right.kindSizes, right.size, wholeScreenOwnerId]);
  const wholeScreenRightFlexPercent = wholeScreenRightSize * 100;
  const rightVisible = right.mode === "open" && right.tree != null;
  const bottomVisible = bottom.mode === "open" && bottom.tree != null;
  const showBottom = bottomVisible || bottomHasMaximized;

  // X-001 narrow form. The left rail holds to its spine (railShell does that)
  // and opens its panel as an overlay; the right rail steps aside, and comes
  // back as an overlay only when something new is opened into it while narrow
  // (a new tab, a different active pane, the region being reopened, or an
  // explicit open of the pane it already shows). The persisted layout is never
  // changed, so widening the window restores it, and the stepped-aside rail
  // stays mounted (hidden and inert) so unsaved edits and writers survive.
  const narrow = phone || railShell.narrow === true;
  // Settings nav switches at 900px (in-flow column from 900px up, top bar below)
  // rather than floating as a narrow overlay.
  const leftOverlay =
    narrow && renderLeftRail && !spineOnly && !isSettingsNav;
  // Settings uses the centre only: the rail of the other tabs steps aside for it in the same way, until the
  // person opens it there.
  const settingsInFront = port.state.surfaces[main.activeSurfaceId ?? ""]?.kind === "settings";
  const stepsAside = narrow || settingsInFront;
  const rightKey = `${right.mode}:${right.activeSurfaceId ?? ""}`;
  const [rightSuppressedKey, setRightSuppressedKey] = useState<string | null>(
    () => (stepsAside && !rightHasMaximized ? rightKey : null),
  );
  const asideFor = `${narrow}:${settingsInFront}`;
  const previousAside = useRef(asideFor);
  useLayoutEffect(() => {
    if (previousAside.current === asideFor) return;
    previousAside.current = asideFor;
    // A large pane stays on screen, also once it is small again.
    setRightSuppressedKey(stepsAside && !rightHasMaximized ? rightKey : null);
  }, [asideFor, stepsAside, rightKey, rightHasMaximized]);
  // What was opened beside Settings belongs to Settings: the other tabs find the rail as they left it.
  const besideSettings = useRef<{ open: boolean; active: string | null; ids: readonly string[]; key: string; lastKey: string } | null>(null);
  useLayoutEffect(() => {
    const before = besideSettings.current;
    if (settingsInFront) {
      besideSettings.current = before ? { ...before, lastKey: rightKey }
        : { open: right.mode === "open", active: right.activeSurfaceId ?? null, ids: surfaceIdsInTree(right.tree), key: rightKey, lastKey: rightKey };
      return;
    }
    besideSettings.current = null;
    // Unchanged there, or opened together with the tab that is in front now.
    if (!before || before.lastKey === before.key || before.lastKey !== rightKey) return;
    for (const id of surfaceIdsInTree(right.tree)) {
      if (port.state.surfaces[id]?.kind === "picker" && !before.ids.includes(id)) port.closeSurface(id);
    }
    // In a narrow window the rail was tucked away before, so it stays tucked away.
    if (narrow) setRightSuppressedKey(before.key);
    const now = port.getState ? port.getState() : port.state;
    if (!before.open) {
      if (now.regions.right.mode === "open") port.closeRegion("right");
    } else if (now.regions.right.mode !== "open") {
      port.restoreRegion("right");
    } else if (before.active && now.regions.right.activeSurfaceId !== before.active && surfaceIdsInTree(now.regions.right.tree).includes(before.active)) {
      port.focusSurface(before.active);
      if (now.regions.main.activeSurfaceId) port.focusSurface(now.regions.main.activeSurfaceId);
    }
  }, [settingsInFront, rightKey, right, port, narrow]);
  const stepsAsideRef = useRef(stepsAside);
  stepsAsideRef.current = stepsAside;
  useEffect(() => {
    const onOpenRequested = (event: Event) => {
      if (!stepsAsideRef.current) return;
      const request = (event as CustomEvent<SurfaceOpenRequest>).detail;
      const state = port.getState ? port.getState() : port.state;
      // Choosing the current chat again leaves main.activeSurfaceId unchanged.
      if (phone && request?.surfaceId === state.activeSurfaceId) closeRailPeek();
      const rightTree = state.regions.right.tree;
      const inRight =
        request?.regionId === "right" ||
        (typeof request?.surfaceId === "string" && surfaceIdsInTree(rightTree).includes(request.surfaceId));
      if (inRight) setRightSuppressedKey(null);
    };
    window.addEventListener(WORKBENCH_SURFACE_OPEN_REQUESTED, onOpenRequested);
    return () => window.removeEventListener(WORKBENCH_SURFACE_OPEN_REQUESTED, onOpenRequested);
  }, [port, phone]);
  // A phone rail is a full page except for a file redirect, which shows
  // the same mounted Files writer as a drawer over the current page.
  const rightOverlay = narrow && rightVisible && !rightHasMaximized && rightKey !== rightSuppressedKey
    && (!phone || port.state.activeSurfaceId === right.activeSurfaceId);
  const drawerId = usePhoneFilesDrawer();
  const filesDrawer = phone && rightOverlay && !!drawerId && drawerId === right.activeSurfaceId;
  const drawerKind = drawerId && port.state.surfaces[drawerId]?.kind;
  const drawerTitle = drawerKind === "browser" ? "Browser" : drawerKind === "mockups" ? "Mock-ups" : "Files";
  useLayoutEffect(() => {
    if (!drawerId || filesDrawer) return;
    // The transient reveal can arrive before React commits the matching
    // layout. Only clear it when the live selection has actually changed.
    const state = port.getState?.() ?? port.state;
    if (!phone || state.activeSurfaceId !== drawerId || state.regions.right.activeSurfaceId !== drawerId) {
      setPhoneFilesDrawer(null);
    }
  }, [drawerId, filesDrawer, phone, port]);
  useEffect(() => () => setPhoneFilesDrawer(null), []);
  const phoneRightPage = phone && !filesDrawer && (rightOverlay || rightHasMaximized);
  // Narrow and stepped aside: still mounted, but hidden and inert.
  const rightStashed = rightVisible && !rightHasMaximized && (narrow ? !rightOverlay : settingsInFront && rightKey === rightSuppressedKey);
  // Hand the keyboard back to main when the rail leaves the screen (stepping
  // aside on narrowing, Escape, a press outside): focus leaves it and main's
  // pane becomes the active one, so Ctrl+W and pane keys never act on a pane
  // that is not on screen.
  const handBackFromRight = () => {
    const side = sideRef.current;
    if (side && document.activeElement instanceof HTMLElement && side.contains(document.activeElement)) {
      document.activeElement.blur();
    }
    const state = port.getState ? port.getState() : port.state;
    const active = state.activeSurfaceId;
    const mainActive = state.regions.main.activeSurfaceId;
    if (active && mainActive && active !== mainActive && surfaceIdsInTree(state.regions.right.tree).includes(active)) {
      port.focusSurface?.(mainActive);
    }
  };
  const handBackRef = useRef(handBackFromRight);
  handBackRef.current = handBackFromRight;
  useLayoutEffect(() => {
    setNarrowRightRailStashed(rightStashed);
    if (rightStashed) handBackRef.current();
  }, [rightStashed]);
  useEffect(() => () => setNarrowRightRailStashed(false), []);
  const showRight = rightVisible || rightHasMaximized;
  // While a pane is expanded, the regions it covers stay mounted (drafts,
  // editors and terminals survive) but are hidden and inert as a whole, so
  // nothing in them (a Files toolbar with its own z-index, the regions being
  // position: static while expanded) paints over or takes input from the
  // expanded pane. Phone pages have their own expand handling.
  const mainBehindMaximized = !phone && hasMaximized && !mainHasMaximized;
  const rightBehindMaximized = !phone && hasMaximized && !rightHasMaximized;
  const bottomBehindMaximized = !phone && hasMaximized && !bottomHasMaximized;

  // rail split (B-080): two rail panes side by side need room, so the
  // rail widens while its root is a row split (1.75x, at most 58% of the
  // content row). Visual only: the saved rail size is unchanged, and it
  // returns to that size when the pair closes.
  const rightPairedSideBySide =
    right.tree?.type === "split" && right.tree.direction === "row";
  const declaredRightShare = useSurfacePreferredRailShare(right.activeSurfaceId);
  const rightPreferredShare = right.tree?.type === "leaf" ? declaredRightShare : null;
  const [rightDraggedSurfaceId, setRightDraggedSurfaceId] = useState<string | null>(null);
  useEffect(() => {
    if (rightDraggedSurfaceId && rightDraggedSurfaceId !== right.activeSurfaceId) {
      setRightDraggedSurfaceId(null);
    }
  }, [rightDraggedSurfaceId, right.activeSurfaceId]);
  const rightUserDragged =
    rightDraggedSurfaceId !== null && rightDraggedSurfaceId === right.activeSurfaceId;
  const rightAutoShare =
    !rightPairedSideBySide &&
    !rightUserDragged &&
    rightPreferredShare !== null &&
    right.size < rightPreferredShare
      ? rightPreferredShare
      : null;
  const rightFlexPercent = rightPairedSideBySide
    ? Math.min(right.size * 1.75, 0.58) * 100
    : (rightAutoShare ?? right.size) * 100;

  const rightGrows = useGrowsInPlace(right.activeSurfaceId) && right.tree?.type === "leaf";
  // A brief is a special kind of rail: it always has the same share of the window, whatever width the other tabs have.
  const rightIsBrief = right.tree?.type === "leaf" && !!right.activeSurfaceId &&
    port.state.surfaces[right.activeSurfaceId]?.presentation === "inspector";
  const roomToGrow = useRoomToGrow();
  const rightLarge = !wholeScreenOwnerId && roomToGrow && rightHasMaximized && rightVisible;

  // Deco: center and right side hang from one bar, including when a right-rail pane takes the whole screen.
  const sharedBar = deco && !phone && !bottomHasMaximized;

  const rootRef = useRef<HTMLDivElement>(null);
  const portRef = useRef(port);
  portRef.current = port;
  useEffect(() => watchTabs(() => portRef.current), []);
  useEffect(() => watchDetails(), []);
  useEffect(() => startBeat(), []);
  const railOverlayRef = useRef<HTMLDivElement | null>(null);
  const sideOverlayRef = useRef<HTMLDivElement | null>(null);
  // Dismiss narrow overlays: Esc, a press outside them, or a navigation in main.
  useEffect(() => {
    if (!leftOverlay && !rightOverlay) return;
    const dismiss = () => {
      if (leftOverlay) closeRailPeek();
      // The stash effect hands the keyboard back to main once it is hidden.
      if (rightOverlay) setRightSuppressedKey(rightKey);
    };
    // Dialogs, the palette and terminals own their Escape; a floating pane
    // handles its own (it returns to its slot).
    const takesEscape = (event: KeyboardEvent) => workbenchShortcutOwner(event.target) === "pane" &&
      !(event.target instanceof Element && event.target.closest("[data-floating-overlay]"));
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      if (!target) return;
      if (railOverlayRef.current?.contains(target)) return;
      if (sideOverlayRef.current?.contains(target)) return;
      // Portaled menus and dialogs opened from inside an overlay are not
      // "outside" it, and the title bar's Show/Hide owns its whole gesture.
      if (target instanceof Element && target.closest("[data-radix-popper-content-wrapper], [role=menu], [role=dialog], [data-narrow-rail-control]")) return;
      dismiss();
    };
    const releaseEscape = bindRailEscapeDismissal(dismiss, takesEscape);
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      releaseEscape();
      window.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [leftOverlay, rightOverlay, rightKey]);
  // The title bar's Hide puts the side panel away; it ended a large pane's size just before.
  const hideRightRef = useRef(() => {});
  hideRightRef.current = () => {
    if (!stepsAside || !rightVisible) return;
    setRightSuppressedKey(`open:${rightHasMaximized ? maximizedSurfaceId : right.activeSurfaceId ?? ""}`);
  };
  useEffect(() => {
    const onHideRequested = () => hideRightRef.current();
    window.addEventListener(NARROW_RIGHT_RAIL_HIDE_REQUESTED, onHideRequested);
    return () => window.removeEventListener(NARROW_RIGHT_RAIL_HIDE_REQUESTED, onHideRequested);
  }, []);
  const mainActiveSurfaceId = main.activeSurfaceId;
  const previousMainActive = useRef(mainActiveSurfaceId);
  useEffect(() => {
    if (previousMainActive.current === mainActiveSurfaceId) return;
    previousMainActive.current = mainActiveSurfaceId;
    closeRailPeek();
  }, [mainActiveSurfaceId]);
  const { activeSurfaceId, floating } = port.state;
  const phoneFloatingPage = phone && floating.some(item => item.ref.surfaceId === activeSurfaceId);
  const phoneBottomPage = phone && showBottom && activeSurfaceId === bottom.activeSurfaceId;
  const hideMain = phoneRightPage || phoneFloatingPage || phoneBottomPage;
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
  useEffect(() => {
    if (!revealed || revealed.surfaceId !== activeSurfaceId) return;
    // Expand leaves the region frame mounted under a second, visible copy.
    // Run in passive useEffect so focusing the revealed frame never forces a
    // synchronous UpdateLayoutTree inside a chat-switch click commit.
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
  useEffect(() => {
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

  const railRef = useRef<HTMLDivElement | null>(null);
  const sideRef = useRef<HTMLDivElement | null>(null);
  // Overlays float above the centre: the header keeps the centre's full width.
  // A stepped-aside rail is hidden (zero width) and reserves no header room; nor
  // does a pane that is large in a narrow window, which has its own row.
  const showRightForHeader = wholeScreenOwnerId
    ? wholeScreenRightOpen
    : showRight && !rightOverlay && !rightStashed && !rightBehindMaximized && !(narrow && rightHasMaximized);
  const shownInSideKey = wholeScreenOwnerId
    ? `ws:${wholeScreenOwnerId}:${wholeScreenRightOpen ? "1" : "0"}:${wholeScreenRightSelection.kind}:${wholeScreenRightFlexPercent}`
    : `${right.tree?.id ?? ""}:${right.activeSurfaceId ?? ""}:${rightHasMaximized ? "1" : "0"}`;
  usePublishRegionWidths(
    rootRef,
    railRef,
    sideRef,
    renderLeftRail && !leftOverlay,
    showRightForHeader,
    shownInSideKey,
  );
  // buildChromeContract only reads left/right open state and whether right has a
  // tree (not numeric sizes or split ratios). Key on those structural booleans
  // and memoize each region chrome so releasing a drag never invalidates every
  // tiled surface's memoized contract and re-renders the whole workbench.
  const leftRegionOpen = port.state.regions.left.mode === "open";
  const rightRegionOpenWithTree =
    port.state.regions.right.mode === "open" && Boolean(port.state.regions.right.tree);
  const chrome = useMemo(
    () => buildChromeContract({ layout: port.state }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [leftRegionOpen, rightRegionOpenWithTree],
  );
  const mainChrome = useMemo(
    () => regionChromeForWorkbenchChrome(chrome, "main", "tile-frame"),
    [chrome],
  );
  const rightChrome = useMemo(
    () => regionChromeForWorkbenchChrome(chrome, "right", "tile-frame"),
    [chrome],
  );
  // The header stands outside of this root and is told by a mark. Asked for with `:has`, the whole window
  // would be gone through again for every letter one writes.
  useLayoutEffect(() => {
    const told = sharedBar ? [document.documentElement, rootRef.current?.closest(".lens-app-shell")] : [];
    for (const element of told) element?.setAttribute("data-has-shared-bar", "");
    return () => { for (const element of told) element?.removeAttribute("data-has-shared-bar"); };
  }, [sharedBar]);
  const bottomChrome = useMemo(
    () => regionChromeForWorkbenchChrome(chrome, "bottom", "tile-frame"),
    [chrome],
  );

  return (
    <WarmTabRegistryProvider>
    <div
      ref={rootRef}
      className="lens-tiled-root"
      data-shared-bar={sharedBar ? "" : undefined}
      data-header-mode={chrome.header.mode}
      // The widths of the rails are for the header, which has its own. Here everything below would be styled anew with each change.
      style={{ [LENS_CONTRACT_HEADER_INSET_VAR]: chrome.header.insetBlockStart } as CSSProperties}
    >
      {renderLeftRail ? (
        <>
          {leftOverlay ? (
            // Holds the spine's place so the content does not jump while the
            // panel floats above it.
            <div className="lens-tiled-rail-spacer" aria-hidden="true" />
          ) : null}
          <div
            ref={(node) => {
              railRef.current = node;
              railOverlayRef.current = leftOverlay ? node : null;
            }}
            className="lens-tiled-rail"
            data-lens-slot="rail"
            data-region="left"
            data-rail-mode={spineOnly ? "spine" : "expanded"}
            data-narrow-overlay={leftOverlay ? "true" : undefined}
            style={{
              flex: spineOnly || leftOverlay ? "0 0 auto" : `0 0 ${left.size * 100}%`,
            }}
          >
            <RailRegion
              contract={railContract}
              renderPane={renderRailPane}
            />
          </div>
          {spineOnly || leftOverlay ? null : (
            <SplitHandle axis="row" onResizeRatio={(r) => port.resizeRegion("left", r)} />
          )}
        </>
      ) : null}

      <div
        className="lens-tiled-content"
        data-has-maximized={hasMaximized ? "true" : undefined}
        data-whole-screen-layout={wholeScreenOwnerId ? "true" : undefined}
        data-whole-screen-right-open={wholeScreenRightOpen ? "true" : undefined}
      >
        {rightLarge ? (
          <GrownPaneEdge
            onLeave={(share) => {
              port.restoreMaximizedSurface();
              if (share !== null) {
                setRightDraggedSurfaceId(right.activeSurfaceId ?? null);
                port.resizeRegion("right", rightPairedSideBySide ? share / 1.75 : share);
              }
            }}
          />
        ) : null}
        {/* Said here and not asked with :has(): a rule of that kind on the frame of the window makes the
            browser look at the whole window again for every element that is added anywhere in it. */}
        <div
          className="lens-tiled-content-row"
          data-beside={
            (showRight && !phone && !rightOverlay && !rightStashed && !(wholeScreenOwnerId && rightHasMaximized)) ||
            (wholeScreenOwnerId && wholeScreenRightOpen)
              ? ""
              : undefined
          }
        >
          {sharedBar ? (
            <SharedBar
              stamp={
                wholeScreenOwnerId
                  ? [
                      port.state,
                      wholeScreenOwnerId,
                      wholeScreenRightOpen,
                      wholeScreenRightState.activeTabId,
                      wholeScreenOwnRightTabs.length,
                      wholeScreenDockedIds.join(","),
                    ]
                  : port.state
              }
            />
          ) : null}
          <div className="lens-tiled-main" hidden={hideMain}
            data-behind-maximized={mainBehindMaximized || undefined}
            ref={node => { if (node) node.inert = filesDrawer || mainBehindMaximized; }}
            style={hideMain ? { display: "none" } : { flex: "1 1 0%" }}>
            <SurfaceVisibilityProvider visible={!hideMain}>
            <RegionFrame
              chrome={mainChrome}
              header={chrome.header}
              region={main}
              port={port}
              renderSurface={renderSurface}
            />
            </SurfaceVisibilityProvider>
          </div>
          {/* A saved pop-out or a view that claims both regions can still own
              a floating reference. On phones it is a page, never a window.
              Keep inactive writers mounted, without changing desktop bounds. */}
          {phone && floating.map(({ id, ref }) => {
            const surface = surfaceForDisplay(port.state.surfaces[ref.surfaceId]);
            if (!surface) return null;
            const active = surface.id === activeSurfaceId;
            return (
              <div key={id} className="lens-tiled-main" hidden={!active}
                style={active ? { flex: "1 1 0%" } : { display: "none" }}>
                <TileFrame chrome={mainChrome} surface={surface} active={active}
                  regionId="main" placement="main" port={port} onFocus={() => port.focusFloatingSurface(id)}>
                  {renderSurface(surface, {
                    frame: "tile", header: chrome.header, regionId: "main",
                    safeAreaClassName: mainChrome.safeAreaClassName,
                  })}
                </TileFrame>
              </div>
            );
          })}
          {phone && showBottom && (
            <div className="lens-tiled-main" hidden={!phoneBottomPage}
              style={phoneBottomPage ? { flex: "1 1 0%" } : { display: "none" }}>
              <RegionFrame chrome={bottomChrome} header={chrome.header} region={bottom}
                port={port} renderSurface={renderSurface} />
            </div>
          )}
          {showRight ? (
            <>
              {filesDrawer && (
                <div className="lens-files-scrim" data-narrow-rail-control=""
                  aria-hidden="true" onClick={closePhoneFilesDrawer} />
              )}
              {phone || rightOverlay || rightStashed || wholeScreenOwnerId ? null : rightIsBrief ? (
                <div className="lens-tile-split-handle lens-tile-split-handle-row" data-fixed="" aria-hidden="true" />
              ) : (
                <SplitHandle
                  axis="row"
                  // While widened for a pair, store the unwidened size so the
                  // rail is not widened twice on every drag.
                  onResizeRatio={(r) => {
                    // Pulled across nearly the whole centre: the pane takes it, and
                    // comes back to the width it had.
                    if (rightGrows && right.activeSurfaceId && 1 - r > TAKES_THE_CENTRE) {
                      port.maximizeSurface(right.activeSurfaceId);
                      return false;
                    }
                    setRightDraggedSurfaceId(right.activeSurfaceId ?? null);
                    port.resizeRegion("right", rightPairedSideBySide ? (1 - r) / 1.75 : 1 - r);
                  }}
                  grip={rightGrows}
                  onDoubleClick={rightGrows && right.activeSurfaceId
                    ? () => port.maximizeSurface(right.activeSurfaceId!) : undefined}
                />
              )}
              <div
                ref={(node) => {
                  if (!wholeScreenOwnerId) {
                    sideRef.current = node;
                    sideOverlayRef.current = rightOverlay ? node : null;
                    applyLastSideWidthToElement(node);
                  }
                  if (node) node.inert = rightStashed || rightBehindMaximized;
                }}
                className={
                  phone || (wholeScreenOwnerId && rightHasMaximized)
                    ? "lens-tiled-main"
                    : "lens-tiled-side"
                }
                data-lens-slot={wholeScreenOwnerId && rightHasMaximized ? undefined : "side"}
                data-region="right-wrap"
                data-phone-files-drawer={filesDrawer || undefined}
                role={filesDrawer ? "region" : undefined}
                aria-label={filesDrawer ? drawerTitle + " drawer" : undefined}
                data-narrow-overlay={rightOverlay && !phone ? "true" : undefined}
                data-narrow-stashed={rightStashed ? "true" : undefined}
                data-behind-maximized={rightBehindMaximized || undefined}
                data-rail-pair={rightPairedSideBySide && !wholeScreenOwnerId ? "row" : undefined}
                hidden={rightStashed || undefined}
                aria-hidden={rightStashed || undefined}
                style={
                  rightStashed
                    ? { display: "none" }
                    : phone || (wholeScreenOwnerId && rightHasMaximized)
                      ? { flex: "1 1 0%" }
                      : rightOverlay
                        ? undefined
                        : { flex: rightIsBrief ? "0 0 var(--lens-rail-brief-width)" : `0 0 ${rightFlexPercent}%` }
                }
              >
                {filesDrawer && <PhoneFilesGrip title={drawerTitle}><PhoneDrawerPlaces current={drawerTitle} layout={port} /></PhoneFilesGrip>}
                {rightOverlay && !phone ? (
                  // The rail's tab strip and frame controls (from the app
                  // header) sit here while the overlay shows.
                  <div
                    className="lens-narrow-rail-header"
                    ref={(node) => registerTitlebarSlot("narrow-rail", node)}
                  />
                ) : null}
                <PhoneDrawerContext.Provider value={filesDrawer ? closePhoneFilesDrawer : null}>
                  <SurfaceVisibilityProvider visible={!rightStashed}>
                  <RegionFrame
                    chrome={rightChrome}
                    header={chrome.header}
                    region={right}
                    port={port}
                    renderSurface={renderSurface}
                  />
                  </SurfaceVisibilityProvider>
                </PhoneDrawerContext.Provider>
              </div>
            </>
          ) : null}
          {wholeScreenOwnerId && wholeScreenRightOpen ? (
            <>
              <SplitHandle
                axis="row"
                onResizeRatio={(r) => {
                  port.resizeRegion("right", 1 - r);
                }}
              />
              <div
                ref={(node) => {
                  sideRef.current = node;
                  applyLastSideWidthToElement(node);
                }}
                className="lens-tiled-side"
                data-lens-slot="side"
                data-whole-screen-side="true"
                data-region="whole-screen-right"
                style={{ flex: `0 0 ${wholeScreenRightFlexPercent}%` }}
              >
                <div
                  className={`lens-ws-right-body ${rightChrome.safeAreaClassName}`.trim()}
                  style={rightChrome.styleVars as CSSProperties}
                >
                  {wholeScreenOwnRightTabs.map((tab) => (
                    <WholeScreenRightTarget
                      key={tab.id}
                      owner={wholeScreenOwnerId}
                      tabId={tab.id}
                      shown={
                        wholeScreenRightSelection.kind === "own" &&
                        wholeScreenRightSelection.tabId === tab.id
                      }
                    />
                  ))}
                  <BesideSurface surface={maximizedSurface ?? null}>
                  {wholeScreenDockedSurfaces.map((dockedSurface) => {
                    const shown =
                      wholeScreenRightSelection.kind === "surface" &&
                      wholeScreenRightSelection.surfaceId === dockedSurface.id;
                    return (
                      <div
                        key={dockedSurface.id}
                        className="lens-ws-right-slot"
                        data-whole-screen-right-surface={dockedSurface.id}
                        hidden={!shown || undefined}
                        aria-hidden={!shown || undefined}
                        ref={(node) => {
                          if (node) node.inert = !shown;
                        }}
                      >
                        <TileFrame
                          chrome={rightChrome}
                          surface={dockedSurface}
                          active={shown}
                          regionId="right"
                          placement="rail"
                          port={port}
                          seat="header"
                          onFocus={() => port.focusSurface(dockedSurface.id)}
                        >
                          <SurfaceVisibilityProvider visible={shown}>
                            <RegionErrorBoundary
                              label={`Surface ${dockedSurface.id}`}
                              resetKey={dockedSurface.id}
                            >
                              {renderSurface(dockedSurface, {
                                frame: "tile",
                                header: chrome.header,
                                regionId: "right",
                                safeAreaClassName: rightChrome.safeAreaClassName,
                              })}
                            </RegionErrorBoundary>
                          </SurfaceVisibilityProvider>
                        </TileFrame>
                      </div>
                    );
                  })}
                  </BesideSurface>
                </div>
              </div>
            </>
          ) : null}
        </div>

        {showBottom && !phone ? (
          <>
            <SplitHandle
              axis="column"
              onResizeRatio={(r) => port.resizeRegion("bottom", 1 - r)}
            />
            <div
              className="lens-tiled-dock"
              data-region="bottom-wrap"
              data-behind-maximized={bottomBehindMaximized || undefined}
              ref={(node) => { if (node) node.inert = bottomBehindMaximized; }}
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
      </div>

      <SideMotion
        root={rootRef}
        side={
          wholeScreenOwnerId
            ? wholeScreenRightOpen
              ? wholeScreenOwnerId
              : null
            : showRight && !narrow && !phone
              ? right.activeSurfaceId ?? null
              : null
        }
        width={
          wholeScreenOwnerId
            ? `${wholeScreenRightFlexPercent}`
            : rightIsBrief
              ? "brief"
              : `${rightFlexPercent}`
        }
        foot={showBottom && !phone ? "foot" : null}
        page={main.activeSurfaceId ?? null}
        covered={(hasMaximized && !wholeScreenOwnerId && !rightLarge) || narrow || phone}
        large={rightLarge}
      />
      {!phone && <FloatingSurfaceLayer
        chrome={chrome}
        port={port}
        renderSurface={renderSurface}
      />}
    </div>
    </WarmTabRegistryProvider>
  );
}

function railShowsProjectsRail(contract: RailContract): boolean {
  return railActiveContributionId(contract) === "projects";
}

/** The same contract with the rail of every other window in it, so nothing is mounted anew on the way to the settings. */
function withProjectsRail(contract: RailContract): RailContract {
  return {
    ...contract,
    composition: {
      kind: "single",
      pane: { surfaceId: "projects", contributionId: "projects", kind: "projects", title: "Projects" },
      paneChrome: "none",
      backdrop: "full-rail",
    },
  };
}

function railShowsSettingsNav(contract: RailContract): boolean {
  return railActiveContributionId(contract) === "settings_nav";
}

function railActiveContributionId(contract: RailContract): string | undefined {
  const composition = contract.composition;
  if (composition.kind === "single") {
    return composition.pane.contributionId;
  }
  if (composition.kind === "tabs") {
    const active =
      composition.panes.find(
        (pane) => (pane.paneId ?? pane.surfaceId) === composition.activePaneId,
      ) ?? composition.panes[0];
    return active?.contributionId;
  }
  return undefined;
}
