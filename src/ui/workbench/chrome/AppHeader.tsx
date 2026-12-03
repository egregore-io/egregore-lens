import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type ComponentType,
  type CSSProperties,
  type SVGProps,
} from "react";
import {
  Download,
  FileText,
  Info,
  MoreHorizontal,
  PanelRight,
  Plus,
  X,
  Pin,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Button,
  IconButton,
} from "@/ui/design/primitives";
import { useProfilePort } from "@/stores/ai/profiles";
import { useSessionChromePort } from "@/stores/session/sessionChrome";
import {
  isLeftRailToggleLocked,
  isSlotStateAllowed,
  useLayoutPort,
} from "@/stores/workbench/layout";
import { setRailShellMode, useRailShell } from "@/stores/workbench/railShell";
import {
  appHeaderStyleVars,
  buildChromeContract,
  buildHeaderContract,
  surfaceContractFor,
  useLayoutCommands,
} from "@/ui/workbench/contracts";
import {
  type SurfaceInstance,
  type WorkbenchPane,
  isTileLeaf,
  paneContributionIdForPane,
  resolvePaneContribution,
  surfaceIdsInTree,
} from "@/ui/workbench/protocol";
import { surfaceToPane } from "@/ui/workbench/surfaces/surfacePaneBridge";
import {
  requestSurfaceParamsUpdate,
  useWorkbenchViewSlotLocks,
} from "@/ui/workbench/routing";
import { SurfaceFrameHeaderSeat } from "@/ui/workbench/frame/SurfaceFrameHeaderSeat";
import { useSurfaceHeaderDeclaration } from "@/ui/workbench/frame/surfaceHeader";
import { SurfaceFrameRailSeat, railStripSeatSurface } from "@/ui/workbench/frame/SurfaceFrameRailSeat";
import { SurfaceTabStripMenu, useRailTabKeepOpen } from "@/ui/workbench/frame/SurfaceTabMenu";
import { runSurfaceFrameAction } from "@/ui/workbench/frame/useSurfaceFrameHotkeys";
import { paneTabShortcutTarget, paneTabStripShortcuts } from "@/ui/design/patterns/navigation/tabShortcuts";
import type { LayoutPort } from "@/ports";
import { HeaderNavigationControls } from "./header/HeaderNavigationControls";
import { TitlebarPortal } from "./titlebarSlots";
import { useNavigationHotkeys } from "./useNavigationHotkeys";
import { HeaderSideControls } from "./header/HeaderSideControls";
import { MarketplaceHeaderControls } from "./header/MarketplaceHeaderControls";
import {
  resolveChatPaneSessionId,
  resolveClosedRightRailTarget,
  resolveSessionInspectTarget,
} from "./sessionBriefRailTarget";
import { useNavigation } from "@/stores/workbench/navigation/NavigationProvider";
import type { AppPage } from "./header/appPage";
import { appPageViewRef } from "@/stores/workbench/navigation/appPageViewRef";
import { newPanePickerOpenInput } from "./newPanePickerOpenInput";
import { FILES_SURFACE_ID } from "@/ui/features/files/filesSurface";
import "./chrome.css";
import { requestNarrowRightRailHide, useNarrowRightRailStashed } from "@/stores/workbench/layout/narrowRightRail";
import { notifySurfaceOpenRequested } from "@/stores/workbench/layout/surfaceReveal";

// Window-spanning top bar at the Shell level (above the layout tree). One
// continuous strip across rail + content + side, so the rail controls
// visually sit at the left edge of the window even though they are not
// inside the rail. Closing the rail doesn't move the controls — they stay put.
//
//   [rail toggles]  Title  ⋯              ▶  [◆ model ▾]   ⌧  [side toggle?]
const DEV_LANE_LABEL = import.meta.env.VITE_LENS_DEV_LABEL?.trim() ?? "";

export function AppHeader() {
  const sessionChrome = useSessionChromePort();
  const {
    activeSessionMeta,
    sessionId: activeSessionId,
    sessionEpisode,
  } = sessionChrome;
  const profilePort = useProfilePort();
  const { activeProfile, profiles } = profilePort;
  const layout = useLayoutPort();
  const layoutCommands = useLayoutCommands(layout);

  const leftRegion = layout.state.regions.left;
  const rightRegion = layout.state.regions.right;
  const chrome = useMemo(
    () => buildChromeContract({ layout: layout.state }),
    [layout.state],
  );
  const railOpen = leftRegion.mode === "open";
  // A rail stepped aside by the narrow form reads as closed here: its toggle
  // reveals it and no seated control acts on a pane that is not on screen.
  const rightStashed = useNarrowRightRailStashed();
  const sideOpen = rightRegion.mode === "open" && rightRegion.tree != null && !rightStashed;

  // THE header contract: title + right-zone items follow the active MAIN
  // surface's contribution. Settings/picker/etc. declare nothing, so the
  // session controls only appear when chat owns the main region.
  const mainRegion = layout.state.regions.main;
  const mainSurface = mainRegion.activeSurfaceId
    ? layout.state.surfaces[mainRegion.activeSurfaceId]
    : null;
  const mainSurfaceContract = mainSurface
    ? surfaceContractFor({
        surface: mainSurface,
        ["active"]: true,
        frame: "tile",
        header: chrome.header,
        layoutActions: layoutCommands,
        regionId: "main",
      })
    : null;
  const mainPane = mainSurface ? surfaceToPane(mainSurface, true) : null;
  const mainContribution = mainPane ? resolvePaneContribution(mainPane) : null;
  // The ⓘ / rail-toggle inspect gesture names the main surface's own
  // contribution: an extension surface by its extensionSurfaceId (e.g.
  // "nexus-conversation", which the Nexus plugin claims). The pane bridge
  // reports every extension surface as "extension", so no plugin ever claimed
  // the gesture and the brief did not open (Owner, 2026-12-02).
  const mainContributionId =
    mainSurface?.kind === "extension" && mainSurface.extensionSurfaceId
      ? mainSurface.extensionSurfaceId
      : mainPane
        ? paneContributionIdForPane(mainPane)
        : null;
  const mainPaneSessionId =
    mainPane?.kind === "chat"
      ? resolveChatPaneSessionId({
          associations: mainPane.associations,
          params: mainPane.params,
          sessionId: mainPane.sessionId ?? null,
        })
      : null;

  const openSessionBriefSurface = useCallback((sessionId?: string | null) => {
    const targetSessionId =
      typeof sessionId === "string" && sessionId.trim().length > 0
        ? sessionId
        : null;
    layout.openSurface({
      kind: "page",
      title: "Brief",
      placement: "tab",
      regionAffinity: "right",
      presentation: "inspector",
      detachable: false,
      ...(targetSessionId ? { sessionId: targetSessionId } : {}),
      ...(targetSessionId
        ? {
            associations: [
              {
                type: "session" as const,
                sessionId: targetSessionId,
                role: "observer" as const,
              },
            ],
          }
        : {}),
      params: {
        contributionId: "session_brief",
        ...(targetSessionId ? { sessionId: targetSessionId } : {}),
      },
    });
  }, [layout]);
  const openNewPanePickerSurface = useCallback(() => {
    layout.openSurface(newPanePickerOpenInput(mainSurface));
  }, [layout, mainSurface]);
  // Tiled regions are the single source of truth; consult slot locks before
  // opening or closing a region.
  const narrowShell = useRailShell().narrow === true;
  const onToggleSide = () => {
    if (rightStashed) {
      notifySurfaceOpenRequested({ regionId: "right" });
      return;
    }
    // Narrow: Hide only steps the overlay aside; the region and its panes stay.
    if (narrowShell && sideOpen) {
      requestNarrowRightRailHide();
      return;
    }
    // Opening the rail lands on the session brief for session-backed chats.
    // Extension chat surfaces receive the same cancelable inspect gesture so
    // their owning plugin can open its own brief without core naming it.
    if (!sideOpen) {
      const event = new CustomEvent("lens:session-inspect", {
        cancelable: true,
        // Claimants must verify the ACTIVE main surface is theirs — a stale
        // "last visited lane" claim hijacked egregore sessions to the nexus
        // agent brief (Owner, 2026-07-05).
        detail: {
          mainContributionId,
          mainExtensionId: mainSurface?.extensionId ?? null,
          mainChatBinding: mainSurface?.chatBinding ?? null,
          mainPanePresentation: mainPane?.presentation ?? null,
          // The gesture is for THIS main pane: claimants read its identity
          // here, never a global "last active" lane (Bravo, 2026-12-02).
          mainSurfaceId: mainSurface?.id ?? null,
          mainSurfaceParams: mainSurface?.params ?? null,
        },
      });
      window.dispatchEvent(event);
      if (event.defaultPrevented) return;
      const railTarget = resolveClosedRightRailTarget({
        activeSessionId: activeSessionIdentity,
        mainPaneKind: mainPane?.kind ?? null,
        mainPanePresentation: mainPane?.presentation ?? null,
        mainPaneSessionId,
      });
      if (railTarget === "egregore-session-brief") {
        openSessionBriefSurface(mainPaneSessionId ?? activeSessionIdentity);
        return;
      }
      if (railTarget === "new-pane") {
        openNewPanePickerSurface();
        return;
      }
      if (!isSlotStateAllowed("right", true)) return;
      layout.restoreRegion("right");
      // Forcing the rail open onto an EMPTY region lands on the New-pane
      // picker (Owner, 2026-07-05) — an open region with nothing in it reads
      // as broken.
      if (rightRegion.tree == null) {
        layout.openSurface(newPanePickerOpenInput(mainSurface));
      }
      return;
    }
    if (isSlotStateAllowed("right", false)) {
      layout.closeRegion("right");
    }
  };
  const slotLocks = useWorkbenchViewSlotLocks();
  const railShell = useRailShell();
  const leftRailLocked = isLeftRailToggleLocked(slotLocks, layout.state);
  const railPanelExpanded = leftRailLocked
    ? railOpen
    : railOpen && railShell.mode === "expanded";
  const onToggleRail = () => {
    if (leftRailLocked) return;
    if (!railOpen) {
      if (!isSlotStateAllowed("left", true)) return;
      setRailShellMode("expanded");
      layout.restoreRegion("left");
      return;
    }
    setRailShellMode(railShell.mode === "expanded" ? "spine" : "expanded");
  };
  const activeSessionIdentity = activeSessionId ?? activeSessionMeta?.id ?? null;
  const sessionInspectTarget = resolveSessionInspectTarget({
    activeSessionId: activeSessionIdentity,
    mainPaneKind: mainPane?.kind ?? null,
    mainPanePresentation: mainPane?.presentation ?? null,
    mainPaneSessionId,
  });
  // The ⓘ inspects a SESSION: selectable only when a native chat has a
  // session identity or an extension declares the active main surface as chat.
  // Everywhere else it's disabled and the inspector stays closed.
  const inspectAvailable =
    sessionInspectTarget === "egregore-session-brief" ||
    sessionInspectTarget === "extension-session-brief";
  const MainHeaderControls = mainContribution?.HeaderControls;
  const MainHeaderRightControls = mainContribution?.HeaderRightControls;
  const cycleNumber = preferredNumber(
    activeSessionMeta?.current_cycle,
    sessionEpisode,
  );
  const sessionTitle =
    activeSessionMeta?.title?.trim() || "New conversation";
  const headerContract = useMemo(
    () =>
      buildHeaderContract({
        devLaneLabel: DEV_LANE_LABEL,
        layout: layout.state,
        mainContribution,
        mainSurface,
        session: { cycle: cycleNumber, title: sessionTitle },
        slotLocks,
      }),
    [cycleNumber, layout.state, mainContribution, mainSurface, sessionTitle, slotLocks],
  );
  const activePage = headerContract.appPage?.page ?? null;
  // ⓘ has EXACTLY ONE behavior (Owner 2026-07-05): it opens the ⓘ pane — the
  // session brief as the right-rail inspector. A cancelable event first lets
  // the owning extension supply its brief for the same pane; native chats fall
  // back to the kernel brief when unclaimed.
  const inspectSession = useCallback(() => {
    if (
      sessionInspectTarget === "new-chat" ||
      sessionInspectTarget === "unavailable"
    ) {
      return;
    }
    const event = new CustomEvent("lens:session-inspect", {
      cancelable: true,
      detail: {
        mainContributionId,
        mainExtensionId: mainSurface?.extensionId ?? null,
        mainChatBinding: mainSurface?.chatBinding ?? null,
        mainPanePresentation: mainPane?.presentation ?? null,
        mainSurfaceId: mainSurface?.id ?? null,
        mainSurfaceParams: mainSurface?.params ?? null,
      },
    });
    window.dispatchEvent(event);
    if (event.defaultPrevented) return;
    if (sessionInspectTarget !== "egregore-session-brief") return;
    openSessionBriefSurface(mainPaneSessionId ?? activeSessionIdentity);
  }, [
    activeSessionIdentity,
    mainContributionId,
    mainSurface?.chatBinding,
    mainSurface?.extensionId,
    mainSurface?.id,
    mainSurface?.params,
    mainPaneSessionId,
    mainPane?.presentation,
    openSessionBriefSurface,
    sessionInspectTarget,
  ]);

  // v23 A-147: when a Brief is already open and active in the right rail,
  // switching the active tiled chat in main retargets that single Brief to the
  // newly selected main chat pane (never opening a closed rail).
  const activeRightSurface = rightRegion.activeSurfaceId
    ? layout.state.surfaces[rightRegion.activeSurfaceId]
    : null;
  const rightBriefActive =
    sideOpen &&
    Boolean(
      activeRightSurface &&
        (activeRightSurface.params?.contributionId === "session_brief" ||
          activeRightSurface.extensionSurfaceId === "nexus-agent-brief" ||
          activeRightSurface.extensionSurfaceId === "nexus-thread-brief"),
    );
  const lastMainBriefKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const key = mainSurface
      ? `${mainSurface.id}:${mainContributionId ?? ""}:${JSON.stringify(mainSurface.params ?? null)}`
      : null;
    if (lastMainBriefKeyRef.current === null) {
      lastMainBriefKeyRef.current = key;
      return;
    }
    if (key === lastMainBriefKeyRef.current) return;
    lastMainBriefKeyRef.current = key;
    if (!rightBriefActive) return;
    if (
      sessionInspectTarget === "new-chat" ||
      sessionInspectTarget === "unavailable"
    ) {
      return;
    }
    inspectSession();
  }, [
    inspectSession,
    mainContributionId,
    mainSurface,
    rightBriefActive,
    sessionInspectTarget,
  ]);
  const {
    to: navigationTo,
    canGoBack,
    canGoForward,
    back,
    forward,
  } = useNavigation();
  useNavigationHotkeys({ canGoBack, canGoForward, back, forward });
  const emitMarketplaceEvent = useCallback(
    (name: string, detail?: Record<string, unknown>) => {
      if (typeof window === "undefined") return;
      const fire = () =>
        window.dispatchEvent(new CustomEvent(name, { detail }));
      fire();
      window.requestAnimationFrame(fire);
    },
    [],
  );

  const navigateMarketplace = useCallback(
    (page: AppPage) => {
      navigationTo(appPageViewRef(page));
    },
    [navigationTo],
  );

  const resetMarketplaceView = useCallback(() => {
    emitMarketplaceEvent("lens:marketplace-reset-view");
  }, [emitMarketplaceEvent]);

  const switchMarketplaceProfile = useCallback(
    async (profileId: string) => {
      if (!profileId) return;
      await profilePort.switchProfile(profileId);
    },
    [profilePort],
  );

  const headerStyle = appHeaderStyleVars(chrome) as CSSProperties;
  const rightSurfaces = surfaceIdsInTree(rightRegion.tree)
    .map((surfaceId) => layout.state.surfaces[surfaceId])
    .filter((surface): surface is NonNullable<typeof surface> =>
      Boolean(surface),
    );
  // Region-claim contract, chrome side: while an exclusive surface holds the
  // right region, the strip is that panel's window chrome, not a tab UI —
  // no add-pane "+", no sibling tabs to imply a stack.
  const rightHeldExclusive =
    headerContract.sideStrip.kind === "exclusive-chrome";
  // presentation:"inspector" surfaces (the session/agent brief) have NO
  // named tab — the ⓘ chip represents them (named tabs are for DM side
  // chats; Owner 2026-07-05). Prefer the active inspector if multiple briefly
  // coexist, and retire any superseded right-rail inspector so ⓘ always tracks
  // the single current Brief.
  const rightInspectorSurfaces = rightSurfaces.filter(
    (surface) => surface.presentation === "inspector",
  );
  const inspectorSurface =
    rightInspectorSurfaces.find(
      (surface) => surface.id === rightRegion.activeSurfaceId,
    ) ?? rightInspectorSurfaces[0];
  const inspectorActive =
    inspectorSurface != null &&
    rightRegion.activeSurfaceId === inspectorSurface.id;
  useEffect(() => {
    if (!inspectorActive || !inspectorSurface) return;
    for (const other of rightInspectorSurfaces) {
      if (other.id !== inspectorSurface.id) {
        layout.closeSurface(other.id);
      }
    }
  }, [inspectorActive, inspectorSurface, layout, rightInspectorSurfaces]);
  const rightPaneSurfaces = (rightHeldExclusive
    ? rightSurfaces.filter(
        (surface) =>
          headerContract.sideStrip.kind === "exclusive-chrome" &&
          surface.id === headerContract.sideStrip.surfaceId,
      )
    : rightSurfaces
  ).filter((surface) => surface.presentation !== "inspector");
  // The strip renders with panes open OR whenever a session owns main — the
  // v23 rail header: a lone rail pane's row sits at the end of the tab strip
  // (TiledRegion seats it there, so the pane draws no row of its own).
  const railSeatSurface = sideOpen ? railStripSeatSurface(layout) : null;
  // ⓘ must be reachable on a session even when the right region is closed
  // (its default state); it stays absent on non-session views with no panes.
  const rightPaneTabs =
    headerContract.sideStrip.kind !== "suppressed" &&
    (rightPaneSurfaces.length > 0 ||
      inspectorSurface != null ||
      inspectAvailable) ? (
      <HeaderEditorTabs
        activeId={
          headerContract.sideStrip.kind === "tabs"
            ? headerContract.sideStrip.activePaneId
            : rightRegion.activeSurfaceId
        }
        exclusive={rightHeldExclusive}
        onAddPane={() =>
          layout.openSurface(newPanePickerOpenInput(mainSurface))
        }
        onClosePane={(pane) => layout.closeSurface(pane.surfaceId ?? pane.id)}
        onOpenSession={() => {
          if (inspectorSurface) {
            layout.focusSurface(inspectorSurface.id);
            notifySurfaceOpenRequested({ surfaceId: inspectorSurface.id });
            return;
          }
          inspectSession();
        }}
        sessionActive={inspectorActive}
        sessionSurfaceId={inspectorSurface?.id ?? null}
        sessionAvailable={inspectAvailable}
        onSelect={(id) => {
          // Choosing a rail tab is an explicit reveal (the narrow form brings
          // a stepped-aside rail back), unlike incidental focus.
          notifySurfaceOpenRequested({ surfaceId: id });
          // Re-clicking the ALREADY-ACTIVE tab of an extension pane is an
          // INSPECT gesture (the side-panel tab chip drills into the pane's
          // subject, e.g. an agent brief). Generic contract — the event
          // names no plugin; the owning extension decides what "inspect"
          // means for its surface, unhandled events are inert.
          const surface = rightPaneSurfaces.find(
            (candidate) => candidate.id === id,
          );
          if (
            id === rightRegion.activeSurfaceId &&
            surface?.kind === "extension" &&
            surface.extensionId &&
            surface.extensionSurfaceId
          ) {
            window.dispatchEvent(
              new CustomEvent("lens:pane-tab-inspect", {
                detail: {
                  extensionId: surface.extensionId,
                  extensionSurfaceId: surface.extensionSurfaceId,
                  params: surface.params ?? {},
                },
              }),
            );
            return;
          }
          layout.focusSurface(id);
        }}
        panes={rightPaneSurfaces.map((surface) =>
          surfaceToPane(surface, surface.id === rightRegion.activeSurfaceId),
        )}
        surfaces={rightPaneSurfaces}
        port={layout}
      />
    ) : null;

  if (headerContract.branch === "app-page" && activePage) {
    // The header page chip reflects the ACTUAL current app-page (derived from
    // the main surface). We used to fall back to marketplaceNav.activePage, but
    // that mirror only resets on a null page — so it goes stale when you leave
    // the marketplace for another app-page (e.g. Open Agents), leaking the
    // Profiles/Scaffolds nav chips there and showing the wrong active chip.
    const marketplaceHeaderPage = activePage;
    return (
      <>
        <div
          className="lens-app-header"
          data-tauri-drag-region
          data-rail-open={railOpen ? "true" : "false"}
          data-side-open={sideOpen ? "true" : "false"}
          style={headerStyle}
        >
          <div aria-hidden="true" className="lens-header-divider" />
          <div className="lens-header-edge-slot lens-header-edge-slot-start" data-no-drag="">
            <TitlebarPortal slot="start">
              <HeaderNavigationControls
                canGoBack={canGoBack}
                canGoForward={canGoForward}
                onBack={back}
                onForward={forward}
                onToggleRail={onToggleRail}
                railOpen={railPanelExpanded}
                railToggleDisabled={leftRailLocked}
              />
            </TitlebarPortal>
          </div>

          <div className="lens-header-main-strip lens-header-main-strip-padded">
            <MarketplaceHeaderControls
              activePage={marketplaceHeaderPage}
              activeProfileId={activeProfile?.profile_id ?? ""}
              activeProfileName={activeProfile?.bundle.name ?? "Profile"}
              profiles={profiles}
              onManage={resetMarketplaceView}
              onNavigate={navigateMarketplace}
              onProfileSelect={(profileId) =>
                void switchMarketplaceProfile(profileId).catch(() => {})
              }
            />
          </div>

          <div aria-hidden="true" className="lens-header-side-slot">
            <div className="lens-header-side-content">
              <div className="lens-header-side-placeholder" />
            </div>
          </div>
        </div>
      </>
    );
  }

  if (headerContract.branch === "rail-only") {
    return (
      <div
        className="lens-app-header lens-app-header-rail-only"
        data-tauri-drag-region
        data-hide-header-divider="true"
        data-rail-open={railOpen ? "true" : "false"}
        data-side-open={sideOpen ? "true" : "false"}
        style={headerStyle}
      >
        <div className="lens-header-edge-slot lens-header-edge-slot-start" data-no-drag="">
          <TitlebarPortal slot="start">
            <HeaderNavigationControls
              canGoBack={canGoBack}
              canGoForward={canGoForward}
              onBack={back}
              onForward={forward}
              onToggleRail={onToggleRail}
              railOpen={railPanelExpanded}
              railToggleDisabled={leftRailLocked}
            />
          </TitlebarPortal>
        </div>
      </div>
    );
  }

  // Alone in main, the surface's frame row is seated here; in a split each
  // pane draws its own row, so the title slot stays empty.
  const mainTree = mainRegion.tree;
  const mainSplit = mainTree != null && !isTileLeaf(mainTree);
  const mainSeated = mainSurface != null && mainTree != null && !mainSplit;
  const mainTitleSeat = (
    <>
      {headerContract.title.kind === "contribution" &&
          mainPane &&
          MainHeaderControls ? (
            <MainHeaderControls
              active={mainPane.active}
              contract={mainSurfaceContract ?? undefined}
              pane={mainPane}
              paneId={mainPane.id}
              slot={mainPane.slot}
              // These controls belong to a TILED surface (pane.id is the
              // surface id); params must flow through the layout store,
              // not the legacy window-pane state.
              updatePaneParams={requestSurfaceParamsUpdate}
            />
          ) : headerContract.title.kind === "chat" ? (
            <>
              <span
                className="lens-header-title-text u-truncate"
                title={
                  headerContract.title.cycle != null
                    ? `${headerContract.title.sessionTitle} · cycle ${headerContract.title.cycle}`
                    : headerContract.title.sessionTitle
                }
              >
                {headerContract.title.sessionTitle}
              </span>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <IconButton
                    type="button"
                    title="Conversation menu"
                    variant="ghost"
                    size="icon-xs"
                    className="lens-header-button"
                  >
                    <MoreHorizontal className="lens-shell-glyph-sm" />
                  </IconButton>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  <DropdownMenuItem disabled>
                    <Download className="lens-shell-menu-glyph" />
                    Export conversation
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    disabled={!inspectAvailable}
                    onSelect={inspectSession}
                  >
                    <Info className="lens-shell-menu-glyph" />
                    Session brief
                  </DropdownMenuItem>
                  <DropdownMenuItem disabled>Rename...</DropdownMenuItem>
                  <DropdownMenuItem disabled>Archive</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </>
          ) : headerContract.title.kind === "plain" ? (
            <span className="lens-header-title-text u-truncate">
              {headerContract.title.text}
            </span>
          ) : null}
    </>
  );
  const mainRightControls =
    headerContract.rightZone.contribution && MainHeaderRightControls && mainPane ? (
      <MainHeaderRightControls
        active={!headerContract.hidden.conversationChrome}
        contract={mainSurfaceContract ?? undefined}
        pane={mainPane}
        paneId={mainPane.id}
        slot="main"
        // mainPane mirrors the main-region tiled surface; route param
        // writes through the layout store.
        updatePaneParams={requestSurfaceParamsUpdate}
      />
    ) : null;

  return (
    <>
      <div
        className="lens-app-header"
        data-tauri-drag-region
        data-hide-header-divider="true"
        data-rail-open={railOpen ? "true" : "false"}
        data-side-open={sideOpen ? "true" : "false"}
        style={headerStyle}
      >
        <div aria-hidden="true" className="lens-header-divider" />
        {/* T-949 (Owner): this slot sits over the top of the left rail, where
          the spine's Projects button is. The header is a window drag region,
          and the OS takes a real press inside one before the page sees it
          (pointer-events: none does not exempt it; 034e8def fixed only the
          page's own hit-testing). The slot is no drag area, so presses reach
          the spine. Same rule in the app-page and rail-only branches. */}
        <div className="lens-header-edge-slot lens-header-edge-slot-start" data-no-drag="">
          {/* Header is a transparent overlay sitting on top of the layout
            panels. Each control re-enables pointer events so clicks land,
            but the strip itself shows whichever panel background is behind
            it — rail-control buttons sit over the rail surface, the title
            sits over the chat surface, side controls sit over the side.

            When the rail is open, this section reserves the rail's width
            via --rail-width so the title lands at the rail's right edge
            (matching the panel boundary below). When closed, the section
            collapses to fit-content and the title hugs the nav buttons. */}
          <TitlebarPortal slot="start">
            <HeaderNavigationControls
              canGoBack={canGoBack}
              canGoForward={canGoForward}
              onBack={back}
              onForward={forward}
              onToggleRail={onToggleRail}
              railOpen={railPanelExpanded}
              railToggleDisabled={leftRailLocked}
            />
          </TitlebarPortal>
        </div>

        <div
          className="lens-header-main-strip"
          // T-883 (Owner): with the main split, each pane's own row sits in
          // this band. The header is a window drag region, which takes every
          // press before the page sees it, so the panes' buttons (⋯ and the
          // rest) were dead. Split, this strip is no drag area and lets
          // presses through to the pane rows.
          data-main-split={mainSplit ? "true" : undefined}
          data-no-drag={mainSplit ? "" : undefined}
        >
          {mainSeated && mainSurface ? (
            <div
              className="lens-header-frame-seat"
              data-hidden={headerContract.hidden.conversationChrome ? "true" : "false"}
            >
              {/* The surface frame's row, seated in the title slot: the
                  surface's identity and items plus the general controls. The
                  H0 title seat and right-zone controls stay its fallbacks. */}
              <SurfaceFrameHeaderSeat
                surface={mainSurface}
                port={layout}
                identityFallback={
                  <div className="lens-header-title-pill">
                    {mainTitleSeat}
                  </div>
                }
                extraTools={mainRightControls}
                beforeCapsule={
                  inspectAvailable ? (
                    // v23 A-003: the chat's ⓘ Brief, right of the header,
                    // washed while the Brief is the rail's showing tab.
                    <IconButton
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      className="lens-header-button lens-header-brief-button"
                      aria-label="Session brief"
                      aria-pressed={inspectorActive}
                      title="Session brief"
                      data-active={inspectorActive ? "true" : undefined}
                      onClick={() => {
                        if (inspectorSurface) {
                          layout.focusSurface(inspectorSurface.id);
                          notifySurfaceOpenRequested({ surfaceId: inspectorSurface.id });
                        } else inspectSession();
                      }}
                    >
                      <Info className="lens-shell-glyph-sm" />
                    </IconButton>
                  ) : undefined
                }
              />
            </div>
          ) : mainSplit ? null : (
            <div
              className="lens-header-title-layer"
              data-hidden={headerContract.hidden.conversationChrome ? "true" : "false"}
            >
              <div className="lens-header-title-pill">{mainTitleSeat}</div>
            </div>
          )}

          <div
            className="lens-header-right-zone"
            data-seated={mainSeated ? "true" : undefined}
            data-hidden={headerContract.hidden.conversationChrome ? "true" : "false"}
          >
            {headerContract.rightZone.house.map((item) =>
              item === "spacer" ? (
                <div className="u-flex-1" data-header-house="spacer" key={item} />
              ) : (
                <div
                  className="lens-header-dev-lane"
                  data-header-house="dev-lane"
                  data-hidden={headerContract.hidden.conversationChrome ? "true" : "false"}
                  key={item}
                  title="Isolated UI test lane"
                >
                  {DEV_LANE_LABEL}
                </div>
              ),
            )}


            {mainSeated || mainSplit ? null : mainRightControls}
          </div>
        </div>

        {/* The active view's slot locks govern the side cluster: while a
            view locks the right slot closed (settings), the toggle/tabs/+
            would be one click from violating it — so they don't render. */}
        {headerContract.sideStrip.kind === "suppressed" ? null : (
          <HeaderSideControls
            freezeSideHeader={false}
            isSideHeaderClosing={false}
            onToggleSide={onToggleSide}
            sideHeaderMinWidth={
              sideOpen
                ? "min(var(--lens-header-side-width), 16rem)"
                : "var(--lens-header-side-closed-width)"
            }
            sideHeaderWidth="var(--lens-header-side-width)"
            sideOpen={sideOpen}
          >
            {rightPaneTabs}
            {railSeatSurface ? (
              <div className="lens-header-rail-seat">
                <SurfaceFrameRailSeat surface={railSeatSurface} port={layout} />
              </div>
            ) : null}
          </HeaderSideControls>
        )}
      </div>
    </>
  );
}

function HeaderEditorTabs({
  activeId,
  exclusive = false,
  onAddPane,
  onClosePane,
  onOpenSession,
  onSelect,
  panes,
  sessionActive = false,
  sessionSurfaceId,
  sessionAvailable = false,
  surfaces = [],
  port,
}: {
  /** The rail's surfaces, for each tab's right-click menu (the frame's ⋯ rows). */
  surfaces?: readonly SurfaceInstance[];
  port?: LayoutPort;
  activeId: string | null;
  /** The region is held by an exclusive surface: window chrome, not tabs. */
  exclusive?: boolean;
  onAddPane: () => void;
  onClosePane: (pane: WorkbenchPane) => void;
  onOpenSession: () => void;
  onSelect: (id: string) => void;
  panes: WorkbenchPane[];
  /** The ⓘ chip IS the session-brief tab: highlighted while the inspector
   *  surface is the region's active display. */
  sessionActive?: boolean;
  sessionSurfaceId: string | null;
  /** ⓘ is selectable only while a session owns the main region. */
  sessionAvailable?: boolean;
}) {
  // The active tab is always in view: a tab opened past the strip's edge
  // (a ticket opened from the board) is scrolled to, never hidden.
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    strip.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]:not([aria-label="Session"])')
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [activeId, panes.length]);
  return (
    <div
      className="u-row u-flex-1 u-min-w-0 u-h-full u-items-center u-gap-1"
      role={exclusive ? undefined : "tablist"}
      {...paneTabStripShortcuts(sessionActive ? sessionSurfaceId : activeId, (id) => {
        if (port) runSurfaceFrameAction(port, "close", id);
      })}
    >
      <SurfaceTabStripMenu
        surfaces={surfaces}
        port={port}
        disabled={exclusive}
        stripRef={strip}
      >
        <div
          ref={strip}
          className="lens-header-side-tabs"
        >
          {/* v23 Brief mini tab (B-077): ⓘ only, first, never closable. It is
              offered only while the main window is a chat (or the Brief is
              already showing); on other screens it is not in the strip. */}
          {sessionAvailable || sessionActive ? (
            <Button
              {...paneTabShortcutTarget(sessionSurfaceId)}
              data-frame-shortcut-owner={sessionSurfaceId ?? ""}
              aria-selected={exclusive ? undefined : sessionActive}
              aria-label="Session"
              className="lens-header-brief-tab"
              disabled={!sessionAvailable}
              onClick={onOpenSession}
              role={exclusive ? undefined : "tab"}
              title="Session brief"
              variant="ghost"
              data-active={sessionActive ? "true" : undefined}
            >
              <span className="lens-header-pane-tab-label">
                <Info aria-hidden="true" className="lens-shell-glyph-sm u-shrink-0" />
              </span>
            </Button>
          ) : null}
          {panes.map((pane) => {
            const surface = surfaces.find(
              (candidate) => candidate.id === (pane.surfaceId ?? pane.id),
            );
            return (
              <HeaderPaneTab
                key={pane.id}
                pane={pane}
                surface={surface}
                port={port}
                exclusive={exclusive}
                isActive={pane.id === activeId}
                onClose={onClosePane}
                onSelect={onSelect}
              />
            );
          })}
        </div>
      </SurfaceTabStripMenu>
      {exclusive ? null : (
        <IconButton
          aria-label="New pane"
          title="New pane"
          variant="ghost"
          size="icon-xs"
          className="lens-header-add-pane u-shrink-0"
          data-testid="header-add-pane"
          onClick={onAddPane}
        >
          <Plus className="lens-shell-glyph-sm" />
        </IconButton>
      )}
    </div>
  );
}

function HeaderPaneTab({
  pane,
  surface,
  port,
  exclusive,
  isActive,
  onClose,
  onSelect,
}: {
  pane: WorkbenchPane;
  surface: SurfaceInstance | undefined;
  port?: LayoutPort;
  exclusive: boolean;
  isActive: boolean;
  onClose: (pane: WorkbenchPane) => void;
  onSelect: (id: string) => void;
}) {
  const keepOpen = useRailTabKeepOpen(surface, port);
  const kept = useSurfaceHeaderDeclaration(surface?.id ?? "")?.keepOpen?.kept === true;
  return (
    <Button
      {...paneTabShortcutTarget(pane.surfaceId ?? pane.id)}
      data-frame-shortcut-owner={surface?.id ?? pane.surfaceId ?? pane.id}
      aria-selected={exclusive ? undefined : isActive}
      onClick={() => onSelect(pane.id)}
      onDoubleClick={() => {
        if (keepOpen?.enabled) keepOpen.run();
      }}
      role={exclusive ? undefined : "tab"}
      variant={isActive ? "primary" : "ghost"}
    >
      <HeaderPaneTabLabel pane={pane} onClose={onClose} kept={kept} />
    </Button>
  );
}

// v23 (B-076): a tab keeps its leading kind icon, shows a pin mark when it
// is kept open, and has its own close after the title (on hover and on the
// showing tab) instead of swapping the icon for a close.
function HeaderPaneTabLabel({
  pane,
  onClose,
  kept = false,
}: {
  pane: WorkbenchPane;
  onClose: (pane: WorkbenchPane) => void;
  kept?: boolean;
}) {
  const contribution = resolvePaneContribution(pane);
  const Icon = headerPaneIcon(contribution?.id, contribution?.Icon);
  const closable = pane.closable !== false;
  return (
    <span className="lens-header-pane-tab-label">
      {Icon ? (
        <Icon
          aria-hidden="true"
          className="lens-shell-glyph-sm u-shrink-0 lens-tab-glyph"
          data-swap="false"
        />
      ) : null}
      <span className="u-truncate">{pane.title}</span>
      {kept ? (
        <Pin aria-label="Kept open" className="lens-tab-kept u-shrink-0" />
      ) : null}
      {closable ? (
        <span
          role="button"
          tabIndex={-1}
          aria-label={`Close ${pane.title}`}
          title={`Close ${pane.title}`}
          className="lens-tab-close u-center u-shrink-0"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            onClose(pane);
          }}
        >
          <X className="lens-shell-glyph-sm" />
        </span>
      ) : null}
    </span>
  );
}

function headerPaneIcon(
  contributionId: string | undefined,
  fallback: ComponentType<SVGProps<SVGSVGElement>> | undefined,
) {
  if (contributionId === FILES_SURFACE_ID) return FileText;
  if (contributionId === "context_explorer") return PanelRight;
  return fallback;
}

function preferredNumber(
  a: number | null | undefined,
  b: number | null | undefined,
): number | null {
  if (typeof a === "number" && Number.isFinite(a)) return a;
  if (typeof b === "number" && Number.isFinite(b)) return b;
  return null;
}
