import {
  useCallback,
  useEffect,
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
import { usePaneNavigation, useWindowPort } from "@/stores/workbench/windows";
import { useProfilePort } from "@/stores/ai/profiles";
import { useSessionChromePort } from "@/stores/session/sessionChrome";
import { useLayoutMax, useLayoutPort } from "@/stores/workbench/layout";
import {
  type AppPaneContributionId,
  type WorkbenchPane,
  isAppPaneContributionId,
  resolvePaneContribution,
  surfaceIdsInTree,
} from "@/ui/workbench/protocol";
import { surfaceToPane } from "@/ui/workbench/surfaces/surfacePaneBridge";
import { HeaderConversationControls } from "./header/HeaderModelControls";
import { HeaderBuiltInScaffoldsPill } from "./header/HeaderScaffoldControls";
import { HeaderNavigationControls } from "./header/HeaderNavigationControls";
import { HeaderSideControls } from "./header/HeaderSideControls";
import { MarketplaceHeaderControls } from "./header/MarketplaceHeaderControls";
import { useHeaderNavigation } from "./header/useHeaderNavigation";
import { useSessionDetailsModal } from "./header/useSessionDetailsModal";

// Window-spanning top bar at the Shell level (above the layout tree). One
// continuous strip across rail + content + side, so the rail controls
// visually sit at the left edge of the window even though they are not
// inside the rail. Closing the rail doesn't move the controls — they stay put.
//
//   [rail toggles]  Title  ⋯              ▶  [◆ model ▾]   ⌧  [side toggle?]
const DEV_LANE_LABEL = import.meta.env.VITE_LENS_DEV_LABEL?.trim() ?? "";
type AppPage = AppPaneContributionId;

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
  const {
    activePane: activeWorkbenchPane,
    closeActivePane,
    openContributionPane,
  } = usePaneNavigation();
  const windows = useWindowPort();
  const layout = useLayoutPort();
  const {
    railOpen: legacyRailOpen,
    setSlotOpen,
    closeSideAndDockInstantly,
  } = useLayoutMax();

  const leftRegion = layout.state.regions.left;
  const rightRegion = layout.state.regions.right;
  const railOpen = leftRegion.mode === "open";
  const sideOpen = rightRegion.mode === "open" && rightRegion.tree != null;
  const sideIsMaximized = layout.state.maximized?.regionId === "right";
  const hideConversationChrome = layout.state.maximized != null;
  const onToggleSide = () =>
    sideOpen ? layout.closeRegion("right") : layout.restoreRegion("right");
  const onToggleSideMaximized = () => {
    if (layout.state.maximized) layout.restoreMaximizedSurface();
    else if (rightRegion.activeSurfaceId)
      layout.maximizeSurface(rightRegion.activeSurfaceId);
  };
  const onToggleRail = () => {
    if (railOpen) {
      layout.closeRegion("left");
      setSlotOpen("left", false);
      return;
    }
    layout.restoreRegion("left");
    setSlotOpen("left", true);
  };
  useEffect(() => {
    if (legacyRailOpen !== railOpen) setSlotOpen("left", railOpen);
  }, [legacyRailOpen, railOpen, setSlotOpen]);

  const activeSurface = layout.state.surfaces[layout.state.activeSurfaceId];
  const activeSurfacePane = activeSurface
    ? surfaceToPane(activeSurface, true)
    : null;
  const activeSurfaceContribution = activeSurfacePane
    ? resolvePaneContribution(activeSurfacePane)
    : null;

  const activePaneContribution = activeWorkbenchPane
    ? resolvePaneContribution(activeWorkbenchPane)
    : null;
  const activePage = appPageFromContributionId(
    activeSurfaceContribution?.id ?? activePaneContribution?.id,
  );
  const ActivePaneHeaderControls = activeSurfaceContribution?.HeaderControls;
  const activePaneForHeader = activeSurfacePane;
  const activePaneIdForHeader = activeSurfaceContribution?.id ?? "";
  const activePaneSlotForHeader = activeSurfacePane?.slot;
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
    activeSessionMeta?.title?.trim() || "New conversation";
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
    closePane: closeActivePane,
    closeSideAndDockInstantly,
    loadSession,
    openPane: openContributionPane,
    sessionId,
  });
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
      openContributionPane(page, { closable: true });
    },
    [openContributionPane],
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
    ? "var(--side-panel-width-px, var(--lens-workbench-right-width, 30vw))"
    : "var(--lens-header-side-closed-width)";
  const railHeaderWidth = railOpen
    ? "var(--rail-panel-width-px, var(--lens-workbench-left-width, 18vw))"
    : "var(--lens-header-rail-closed-width)";
  const headerStyle = {
    "--lens-header-rail-width": railHeaderWidth,
    "--lens-header-side-width": sideHeaderWidth,
  } as CSSProperties;
  const rightSurfaces = surfaceIdsInTree(rightRegion.tree)
    .map((surfaceId) => layout.state.surfaces[surfaceId])
    .filter((surface): surface is NonNullable<typeof surface> =>
      Boolean(surface),
    );
  const rightPaneTabs =
    rightSurfaces.length > 0 ? (
      <HeaderEditorTabs
        activeId={rightRegion.activeSurfaceId}
        onOpenSession={openSessionDetails}
        onSelect={(id) => layout.focusSurface(id)}
        panes={rightSurfaces.map((surface) =>
          surfaceToPane(surface, surface.id === rightRegion.activeSurfaceId),
        )}
      />
    ) : null;

  if (activePage) {
    const marketplaceHeaderPage = marketplaceNav.activePage ?? activePage;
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
          <div className="lens-header-edge-slot lens-header-edge-slot-start">
            <HeaderNavigationControls
              canGoBack={globalNav.canGoBack}
              canGoForward={globalNav.canGoForward}
              onBack={() => navigateGlobalHistory(-1)}
              onForward={() => navigateGlobalHistory(1)}
              onToggleRail={onToggleRail}
              railOpen={railOpen}
            />
          </div>

          <div className="lens-header-main-strip px-3">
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

          <div aria-hidden="true" className="lens-header-side-slot">
            <div className="lens-header-side-content flex h-full min-w-0 items-center justify-end">
              <div className="hidden h-full min-w-0 flex-1 items-center overflow-hidden pl-1" />
            </div>
          </div>
        </div>
        {sessionDetailsModal}
      </>
    );
  }

  if (sideIsMaximized) {
    return (
      <>
        {railOpen ? (
          <div
            className="lens-app-header lens-app-header-rail-only"
            data-tauri-drag-region
            data-hide-header-divider="true"
            data-rail-open="true"
            data-side-open={sideOpen ? "true" : "false"}
            style={headerStyle}
          >
            <div className="lens-header-edge-slot lens-header-edge-slot-start">
              <HeaderNavigationControls
                canGoBack={globalNav.canGoBack}
                canGoForward={globalNav.canGoForward}
                onBack={() => navigateGlobalHistory(-1)}
                onForward={() => navigateGlobalHistory(1)}
                onToggleRail={onToggleRail}
                railOpen={railOpen}
              />
            </div>
          </div>
        ) : null}
        {sessionDetailsModal}
      </>
    );
  }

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
        <div className="lens-header-edge-slot lens-header-edge-slot-start">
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
            onToggleRail={onToggleRail}
            railOpen={railOpen}
          />
        </div>

        <div className="lens-header-main-strip">
          <div
            className={`lens-header-title-layer pointer-events-none h-full min-w-0 items-center pl-5 pr-2 ${
              hideConversationChrome ? "hidden" : "flex"
            }`}
          >
            <div className="lens-header-title-pill pointer-events-auto flex h-full min-w-0 items-center gap-0.5 transition-colors">
              {activePaneForHeader && ActivePaneHeaderControls ? (
                <ActivePaneHeaderControls
                  active={activePaneForHeader.active}
                  pane={activePaneForHeader}
                  paneId={activePaneIdForHeader}
                  slot={activePaneSlotForHeader ?? activePaneForHeader.slot}
                  updatePaneParams={windows.updatePaneParams}
                />
              ) : (
                <>
                  <span
                    className="truncate font-medium"
                    title={
                      cycleNumber != null
                        ? `${sessionTitle} · cycle ${cycleNumber}`
                        : sessionTitle
                    }
                  >
                    {sessionTitle}
                  </span>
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

          <div className="lens-header-right-zone">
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

            <HeaderConversationControls
              canContinueSession={canContinueSession}
              hidden={hideConversationChrome}
              onContinueSession={() => {
                void continueSession();
              }}
            />
            <HeaderBuiltInScaffoldsPill hidden={hideConversationChrome} />
          </div>
        </div>

        <HeaderSideControls
          freezeSideHeader={false}
          isSideHeaderClosing={false}
          onToggleSide={onToggleSide}
          onToggleSideMaximized={onToggleSideMaximized}
          sideHeaderMinWidth={
            sideOpen
              ? "min(var(--lens-header-side-width), 16rem)"
              : "var(--lens-header-side-closed-width)"
          }
          sideHeaderWidth="var(--lens-header-side-width)"
          sideIsMaximized={sideIsMaximized}
          sideOpen={sideOpen}
        >
          {rightPaneTabs}
        </HeaderSideControls>
      </div>
      {sessionDetailsModal}
    </>
  );
}

function HeaderEditorTabs({
  activeId,
  onOpenSession,
  onSelect,
  panes,
}: {
  activeId: string | null;
  onOpenSession: () => void;
  onSelect: (id: string) => void;
  panes: WorkbenchPane[];
}) {
  return (
    <div className="lens-header-side-tabs" role="tablist">
      <Button
        aria-selected="false"
        aria-label="Session"
        onClick={onOpenSession}
        role="tab"
        title="Session"
        variant="ghost"
      >
        <span className="lens-header-pane-tab-label">
          <Info aria-hidden="true" className="size-3.5 shrink-0" />
        </span>
      </Button>
      {panes.map((pane) => (
        <Button
          aria-selected={pane.id === activeId}
          key={pane.id}
          onClick={() => onSelect(pane.id)}
          role="tab"
          variant={pane.id === activeId ? "primary" : "ghost"}
        >
          <HeaderPaneTabLabel pane={pane} />
        </Button>
      ))}
    </div>
  );
}

function HeaderPaneTabLabel({ pane }: { pane: WorkbenchPane }) {
  const contribution = resolvePaneContribution(pane);
  const Icon = headerPaneIcon(contribution?.id, contribution?.Icon);
  return (
    <span className="lens-header-pane-tab-label">
      {Icon ? <Icon aria-hidden="true" className="size-3.5 shrink-0" /> : null}
      <span className="truncate">{pane.title}</span>
    </span>
  );
}

function headerPaneIcon(
  contributionId: string | undefined,
  fallback: ComponentType<SVGProps<SVGSVGElement>> | undefined,
) {
  if (contributionId === "explorer") return FileText;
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

function appPageFromContributionId(
  contributionId: string | null | undefined,
): AppPage | null {
  return isAppPaneContributionId(contributionId) ? contributionId : null;
}
