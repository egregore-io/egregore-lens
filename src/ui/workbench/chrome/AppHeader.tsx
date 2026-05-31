import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Download,
  Info,
  MoreHorizontal,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  IconButton,
} from "@/ui/design/primitives";
import { useWindowPort } from "@/stores/workbench/windows";
import { useProfilePort } from "@/stores/ai/profiles";
import { useSessionChromePort } from "@/stores/session/sessionChrome";
import { useLayoutMax } from "@/stores/workbench/layout";
import { useAppPage, type AppPage } from "@/stores/workbench/appChrome";
import {
  findActiveWorkbenchPane,
  resolvePaneContribution,
} from "@/ui/workbench/protocol";
import { HeaderConversationControls } from "./header/HeaderModelControls";
import { HeaderBuiltInScaffoldsPill } from "./header/HeaderScaffoldControls";
import { HeaderNavigationControls } from "./header/HeaderNavigationControls";
import { HeaderSideControls } from "./header/HeaderSideControls";
import { MarketplaceHeaderControls } from "./header/MarketplaceHeaderControls";
import { useHeaderNavigation } from "./header/useHeaderNavigation";
import { useSessionDetailsModal } from "./header/useSessionDetailsModal";
import { registerExtensionPaneContributions } from "../routing/extensionPaneContributions";

registerExtensionPaneContributions();

// Window-spanning top bar at the Shell level (above the layout tree). One
// continuous strip across rail + content + side, so the rail controls
// visually sit at the left edge of the window even though they are not
// inside the rail. Closing the rail doesn't move the controls — they stay put.
//
//   [rail toggles]  Title  ⋯              ▶  [◆ model ▾]   ⌧  [side toggle?]
const HEADER_OPEN_ANIMATION_MS = 360;
const HEADER_CLOSE_ANIMATION_MS = 360;
const DEV_LANE_LABEL = import.meta.env.VITE_LENS_DEV_LABEL?.trim() ?? "";

export function AppHeader() {
  const sessionChrome = useSessionChromePort();
  const {
    activeSessionMeta,
    continueSession,
    getSessionDetails: loadSessionDetails,
    inFlight,
    loadSession,
    sessionEpisode,
    sessionId,
  } = sessionChrome;
  const profilePort = useProfilePort();
  const { activeProfile, profiles } = profilePort;
  const { openPage, closePage } = useAppPage();
  const windows = useWindowPort();
  const {
    railOpen,
    toggleRail,
    sideOpen,
    toggleSide,
    closeSideAndDockInstantly,
    maximized,
    toggle,
  } = useLayoutMax();
  const previousSideOpenRef = useRef(sideOpen);
  const [sideHeaderTransitioning, setSideHeaderTransitioning] = useState(false);
  const [sideHeaderClosing, setSideHeaderClosing] = useState(false);
  const hideConversationChrome = maximized != null;
  const sideIsMaximized = maximized === "side";
  const activeWorkbenchPane = useMemo(
    () => findActiveWorkbenchPane(windows),
    [windows.activePaneId, windows.floatingPanes, windows.slots],
  );
  const activePaneContribution = activeWorkbenchPane
    ? resolvePaneContribution(activeWorkbenchPane)
    : null;
  const activePage = appPageFromContributionId(activePaneContribution?.id);
  const ActivePaneHeaderControls = activePaneContribution?.HeaderControls;
  const canContinueSession = Boolean(
    sessionId &&
    !inFlight &&
    !activeSessionMeta?.is_running &&
    activeSessionMeta?.awaiting_assistant,
  );
  const cycleNumber = preferredNumber(
    activeSessionMeta?.current_cycle,
    sessionEpisode,
  );
  const sessionTitle =
    cycleNumber != null ? `Cycle ${cycleNumber}` : "New conversation";
  const { openSessionDetails, sessionDetailsModal } = useSessionDetailsModal({
    activeSessionMeta,
    loadSessionDetails,
    sessionId,
  });
  const {
    globalNav,
    marketplaceNav,
    navigateGlobalHistory,
  } = useHeaderNavigation({
    activePage,
    closePage,
    closeSideAndDockInstantly,
    loadSession,
    openPage,
    sessionId,
  });
  const sideOpenChangedThisRender = previousSideOpenRef.current !== sideOpen;
  const sideHeaderClosingThisRender = previousSideOpenRef.current && !sideOpen;
  const isSideHeaderClosing =
    !sideOpen && (sideHeaderClosingThisRender || sideHeaderClosing);
  const freezeSideHeader = sideOpenChangedThisRender || sideHeaderTransitioning;

  useEffect(() => {
    if (previousSideOpenRef.current === sideOpen) return;
    const closing = previousSideOpenRef.current && !sideOpen;
    previousSideOpenRef.current = sideOpen;
    setSideHeaderTransitioning(true);
    setSideHeaderClosing(closing);
    const timeoutId = window.setTimeout(
      () => {
        setSideHeaderTransitioning(false);
        setSideHeaderClosing(false);
      },
      closing ? HEADER_CLOSE_ANIMATION_MS : HEADER_OPEN_ANIMATION_MS,
    );
    return () => window.clearTimeout(timeoutId);
  }, [sideOpen]);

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
      openPage(page, { kind: "catalog" });
    },
    [openPage],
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

  const sideHeaderWidth = sideOpen
    ? "var(--side-drawer-content-width, var(--side-panel-width-px, 30vw))"
    : "0px";
  const sideHeaderMinWidth =
    sideOpen || freezeSideHeader
      ? "0px"
      : "calc(var(--lens-header-control-size) + 0.5rem)";
  const railHeaderWidth = railOpen
    ? "var(--rail-panel-width-px, var(--rail-width, 18vw))"
    : "calc(var(--lens-header-control-size) * 3 + 1.75rem)";

  if (activePage) {
    const marketplaceHeaderPage = marketplaceNav.activePage ?? activePage;
    const showExtensionSideTabs = false;
    return (
      <>
        <div className="lens-app-header pointer-events-none absolute inset-x-0 top-0 z-50 flex">
          <div aria-hidden="true" className="lens-header-divider" />
          <div
            className="lens-header-edge-slot pointer-events-auto flex h-full min-w-0 shrink-0 items-center gap-1 overflow-hidden px-2"
            style={{ width: railHeaderWidth }}
          >
            <HeaderNavigationControls
              canGoBack={globalNav.canGoBack}
              canGoForward={globalNav.canGoForward}
              onBack={() => navigateGlobalHistory(-1)}
              onForward={() => navigateGlobalHistory(1)}
              onToggleRail={toggleRail}
              railOpen={railOpen}
            />
          </div>

          <div className="pointer-events-auto flex h-full min-w-0 flex-1 items-center overflow-hidden px-3">
            <MarketplaceHeaderControls
              activePage={marketplaceHeaderPage}
              activeProfileId={activeProfile?.profile_id ?? ""}
              activeProfileName={activeProfile?.bundle.name ?? "Profile"}
              profiles={profiles}
              onManage={resetMarketplaceView}
              onNavigate={navigateMarketplace}
              onProfileSelect={(profileId) =>
                void switchMarketplaceProfile(profileId)
              }
            />
          </div>

          <div
            aria-hidden={!showExtensionSideTabs}
            className={`lens-header-side-slot ${
              showExtensionSideTabs
                ? "pointer-events-auto"
                : "pointer-events-none"
            } flex h-full min-w-0 shrink-0 items-center justify-end overflow-hidden bg-transparent`}
            style={{
              width: sideOpen ? sideHeaderWidth : "0px",
              minWidth: "0px",
            }}
          >
            <div className="lens-header-side-content flex h-full min-w-0 items-center justify-end">
              <div
                className={`h-full min-w-0 flex-1 items-center overflow-hidden pl-1 ${
                  sideOpen && showExtensionSideTabs ? "flex" : "hidden"
                }`}
              />
            </div>
          </div>
        </div>
        {sessionDetailsModal}
      </>
    );
  }

  return (
    <>
      <div
        className="lens-app-header pointer-events-none absolute inset-x-0 top-0 z-50 flex"
        data-hide-header-divider="true"
      >
        <div aria-hidden="true" className="lens-header-divider" />
        <div
          className="lens-header-edge-slot pointer-events-auto flex h-full min-w-0 shrink-0 items-center gap-1 overflow-hidden px-2"
          style={{ width: railHeaderWidth }}
        >
          {/* Header is a transparent overlay sitting on top of the layout
            panels. Each control is `pointer-events-auto` so clicks land,
            but the strip itself shows whichever panel's bg is behind it —
            rail-control buttons sit over the rail (bg-card), title sits
            over the chat (bg-panel), side controls sit over the side.

            When the rail is open, this section reserves the rail's width
            via --rail-width so the title lands at the rail's right edge
            (matching the panel boundary below). When closed, the section
            collapses to fit-content and the title hugs the nav buttons. */}
          <HeaderNavigationControls
            canGoBack={globalNav.canGoBack}
            canGoForward={globalNav.canGoForward}
            onBack={() => navigateGlobalHistory(-1)}
            onForward={() => navigateGlobalHistory(1)}
            onToggleRail={toggleRail}
            railOpen={railOpen}
          />
        </div>

        <div
          className={`lens-header-title-layer pointer-events-none h-full min-w-0 shrink-0 items-center pl-5 pr-2 ${
            hideConversationChrome ? "hidden" : "flex"
          }`}
        >
          <div className="lens-header-title-pill pointer-events-auto flex h-full min-w-0 items-center gap-1">
            {activeWorkbenchPane && ActivePaneHeaderControls ? (
              <ActivePaneHeaderControls
                active={activeWorkbenchPane.active}
                pane={activeWorkbenchPane}
                paneId={activePaneContribution.id}
                slot={legacyHeaderSlotForPane(activeWorkbenchPane.slot)}
                updatePaneParams={windows.updatePaneParams}
              />
            ) : (
              <>
                <span className="truncate font-medium">{sessionTitle}</span>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <IconButton
                      type="button"
                      title="Conversation menu"
                      variant="ghost"
                      size="icon-xs"
                      className="lens-header-button flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      <MoreHorizontal className="size-3.5" />
                    </IconButton>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start">
                    <DropdownMenuItem disabled>
                      <Download className="mr-2 size-3.5" />
                      Export conversation
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onSelect={openSessionDetails}>
                      <Info className="mr-2 size-3.5" />
                      Details
                    </DropdownMenuItem>
                    <DropdownMenuItem disabled>Rename...</DropdownMenuItem>
                    <DropdownMenuItem disabled>Archive</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </>
            )}
          </div>
        </div>

        <div className="lens-header-right-zone flex h-full min-w-0 flex-1 items-center justify-end overflow-hidden">
          <div className="flex-1" />
          {DEV_LANE_LABEL ? (
            <div
              className={`lens-header-dev-lane pointer-events-auto mr-3 ${
                hideConversationChrome ? "hidden" : "flex"
              }`}
              title="Isolated UI test lane"
            >
              {DEV_LANE_LABEL}
            </div>
          ) : null}

          {/* Right-side controls cluster — wrapped so pointer-events-auto
            applies to all of them (the AppHeader root is pointer-events-
            none so the spacer doesn't trap clicks meant for the panels
            below the overlay). */}
          <HeaderConversationControls
            canContinueSession={canContinueSession}
            hidden={hideConversationChrome}
            onContinueSession={() => {
              void continueSession();
            }}
          />
          <HeaderBuiltInScaffoldsPill hidden={hideConversationChrome} />
        </div>

        {/* Side controls mirror the side drawer shape while the workbench owns
          the actual tab strip and pane rendering. */}
        <HeaderSideControls
          freezeSideHeader={freezeSideHeader}
          isSideHeaderClosing={isSideHeaderClosing}
          onToggleSide={toggleSide}
          onToggleSideMaximized={() => toggle("side")}
          sideHeaderMinWidth={sideHeaderMinWidth}
          sideHeaderWidth={sideHeaderWidth}
          sideIsMaximized={sideIsMaximized}
          sideOpen={sideOpen}
        />
      </div>
      {sessionDetailsModal}
    </>
  );
}

// Migration Phase 6 compatibility adapter: header controls should consume
// WorkbenchSlotId directly after legacy surface slot props are removed.
function legacyHeaderSlotForPane(slot: "bottom" | "left" | "main" | "right") {
  if (slot === "left") return "rail";
  if (slot === "right") return "side";
  if (slot === "bottom") return "dock";
  return "center";
}

function preferredNumber(
  a: number | null | undefined,
  b: number | null | undefined,
): number | null {
  if (typeof a === "number" && Number.isFinite(a)) return a;
  if (typeof b === "number" && Number.isFinite(b)) return b;
  return null;
}

function appPageFromContributionId(
  contributionId: string | null | undefined,
): AppPage | null {
  if (
    contributionId === "extensions" ||
    contributionId === "agents" ||
    contributionId === "profiles" ||
    contributionId === "scaffolds"
  ) {
    return contributionId;
  }
  return null;
}
