import {
  useCallback,
  useMemo,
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
import { usePaneNavigation } from "@/stores/workbench/windows";
import { useProfilePort } from "@/stores/ai/profiles";
import { useSessionChromePort } from "@/stores/session/sessionChrome";
import { useLayoutMax, useLayoutPort } from "@/stores/workbench/layout";
import {
  appHeaderStyleVars,
  buildChromeContract,
  buildSurfaceContractFromInstance,
} from "@/ui/workbench/contracts";
import {
  type AppPaneContributionId,
  type WorkbenchPane,
  isAppPaneContributionId,
  resolvePaneContribution,
  surfaceIdsInTree,
} from "@/ui/workbench/protocol";
import { surfaceToPane } from "@/ui/workbench/surfaces/surfacePaneBridge";
import {
  requestSurfaceParamsUpdate,
  useWorkbenchViewSlotLocks,
} from "@/ui/workbench/routing";
import { HeaderNavigationControls } from "./header/HeaderNavigationControls";
import { HeaderSideControls } from "./header/HeaderSideControls";
import { MarketplaceHeaderControls } from "./header/MarketplaceHeaderControls";
import {
  useHeaderNavigation,
  type HeaderNavExtensionSurface,
} from "./header/useHeaderNavigation";
import { useSessionDetailsModal } from "./header/useSessionDetailsModal";
import "./chrome.css";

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
    getSessionDetails: loadSessionDetails,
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
  const layout = useLayoutPort();
  const { setSlotOpen, closeSideAndDockInstantly } = useLayoutMax();

  const leftRegion = layout.state.regions.left;
  const rightRegion = layout.state.regions.right;
  const chrome = buildChromeContract({ layout: layout.state });
  const railOpen = leftRegion.mode === "open";
  const sideOpen = rightRegion.mode === "open" && rightRegion.tree != null;
  const sideIsMaximized = layout.state.maximized?.regionId === "right";
  const hideConversationChrome = layout.state.maximized != null;
  // setSlotOpen drives the tiled region and keeps the legacy boolean mirror
  // in sync (and consults the active view's slot locks).
  const onToggleSide = () => setSlotOpen("right", !sideOpen);
  const onToggleSideMaximized = () => {
    if (layout.state.maximized) layout.restoreMaximizedSurface();
    else if (rightRegion.activeSurfaceId)
      layout.maximizeSurface(rightRegion.activeSurfaceId);
  };
  const onToggleRail = () => setSlotOpen("left", !railOpen);

  const activeSurface = layout.state.surfaces[layout.state.activeSurfaceId];
  const activeSurfaceContract = activeSurface
    ? buildSurfaceContractFromInstance({
        surface: activeSurface,
        ["active"]: true,
        frame: "tile",
        header: chrome.header,
        layoutActions: layout,
        regionId: activeSurface.regionAffinity,
      })
    : null;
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
  // THE header contract: title + right-zone items follow the active MAIN
  // surface's contribution. Settings/picker/etc. declare nothing, so the
  // session controls only appear when chat owns the main region.
  const mainRegion = layout.state.regions.main;
  const mainSurface = mainRegion.activeSurfaceId
    ? layout.state.surfaces[mainRegion.activeSurfaceId]
    : null;
  const mainSurfaceContract = mainSurface
    ? buildSurfaceContractFromInstance({
        surface: mainSurface,
        ["active"]: true,
        frame: "tile",
        header: chrome.header,
        layoutActions: layout,
        regionId: "main",
      })
    : null;
  const mainPane = mainSurface ? surfaceToPane(mainSurface, true) : null;
  const mainContribution = mainPane ? resolvePaneContribution(mainPane) : null;
  const MainHeaderRightControls = mainContribution?.HeaderRightControls;
  const mainIsChat = mainContribution?.id === "chat";
  const slotLocks = useWorkbenchViewSlotLocks();
  const rightLockedClosed = slotLocks.right?.mode === "locked-closed";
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
  const mainExtensionSurfaceForNav = useMemo<HeaderNavExtensionSurface | null>(() => {
    if (
      mainSurface?.kind !== "extension" ||
      !mainSurface.extensionId ||
      !mainSurface.extensionSurfaceId
    ) {
      return null;
    }
    const params: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(mainSurface.params ?? {})) {
      if (key === "edit") continue; // transient hero-editor flag, not navigation
      params[key] = value;
    }
    return {
      extensionId: mainSurface.extensionId,
      extensionSurfaceId: mainSurface.extensionSurfaceId,
      params,
      title: mainSurface.title,
    };
  }, [mainSurface]);
  const openExtensionSurfaceForNav = useCallback(
    (entry: HeaderNavExtensionSurface) => {
      layout.openSurface({
        kind: "extension",
        placement: "tab",
        regionAffinity: "main",
        extensionId: entry.extensionId,
        extensionSurfaceId: entry.extensionSurfaceId,
        params: entry.params,
        title: entry.title,
      });
    },
    [layout],
  );
  const focusMainChatForNav = useCallback(() => {
    // The follow-active main chat (no pinned session binding) is the surface
    // session history entries refer to. Focus it rather than minting another.
    const followActiveChat = Object.values(layout.state.surfaces).find(
      (surface) =>
        surface.kind === "chat" &&
        surface.regionAffinity === "main" &&
        !surface.sessionId,
    );
    if (followActiveChat) {
      layout.focusSurface(followActiveChat.id);
      return;
    }
    layout.openSurface({
      kind: "chat",
      placement: "tab",
      regionAffinity: "main",
      title: "Chat",
    });
  }, [layout]);
  const {
    globalNav,
    marketplaceNav,
    navigateGlobalHistory,
  } = useHeaderNavigation({
    activePage,
    closePane: closeActivePane,
    closeSideAndDockInstantly,
    focusMainChat: focusMainChatForNav,
    loadSession,
    mainExtensionSurface: mainExtensionSurfaceForNav,
    mainSurfaceKind: mainSurface?.kind ?? null,
    openExtensionSurface: openExtensionSurfaceForNav,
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

  const headerStyle = appHeaderStyleVars(chrome) as CSSProperties;
  const rightSurfaces = surfaceIdsInTree(rightRegion.tree)
    .map((surfaceId) => layout.state.surfaces[surfaceId])
    .filter((surface): surface is NonNullable<typeof surface> =>
      Boolean(surface),
    );
  // Region-claim contract, chrome side: while an exclusive surface holds the
  // right region, the strip is that panel's window chrome, not a tab UI —
  // no add-pane "+", no sibling tabs to imply a stack.
  const rightHeldExclusive = rightSurfaces.some(
    (surface) => surface.regionClaim === "exclusive",
  );
  const rightPaneTabs =
    rightSurfaces.length > 0 ? (
      <HeaderEditorTabs
        activeId={rightRegion.activeSurfaceId}
        exclusive={rightHeldExclusive}
        onAddPane={() =>
          layout.openSurface({
            kind: "picker",
            title: "New pane",
            placement: "tab",
            regionAffinity: "right",
          })
        }
        onClosePane={(pane) => layout.closeSurface(pane.surfaceId ?? pane.id)}
        onOpenSession={openSessionDetails}
        onSelect={(id) => layout.focusSurface(id)}
        panes={(rightHeldExclusive
          ? rightSurfaces.filter(
              (surface) => surface.regionClaim === "exclusive",
            )
          : rightSurfaces
        ).map((surface) =>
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

          <div className="lens-header-main-strip lens-header-main-strip-padded">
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
            <div className="lens-header-side-content">
              <div className="lens-header-side-placeholder" />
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
            panels. Each control re-enables pointer events so clicks land,
            but the strip itself shows whichever panel background is behind
            it — rail-control buttons sit over the rail surface, the title
            sits over the chat surface, side controls sit over the side.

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
            className="lens-header-title-layer"
            data-hidden={hideConversationChrome ? "true" : "false"}
          >
            <div className="lens-header-title-pill">
              {activePaneForHeader && ActivePaneHeaderControls ? (
                <ActivePaneHeaderControls
                  active={activePaneForHeader.active}
                  contract={activeSurfaceContract ?? undefined}
                  pane={activePaneForHeader}
                  paneId={activePaneIdForHeader}
                  slot={activePaneSlotForHeader ?? activePaneForHeader.slot}
                  // These controls belong to a TILED surface (pane.id is the
                  // surface id); params must flow through the layout store,
                  // not the legacy window-pane state.
                  updatePaneParams={requestSurfaceParamsUpdate}
                />
              ) : mainIsChat ? (
                <>
                  <span
                    className="lens-header-title-text u-truncate"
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
                      <DropdownMenuItem onSelect={openSessionDetails}>
                        <Info className="lens-shell-menu-glyph" />
                        Details
                      </DropdownMenuItem>
                      <DropdownMenuItem disabled>Rename...</DropdownMenuItem>
                      <DropdownMenuItem disabled>Archive</DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </>
              ) : (
                <span className="lens-header-title-text u-truncate">
                  {mainSurface?.title ?? mainContribution?.title ?? ""}
                </span>
              )}
            </div>
          </div>

          <div className="lens-header-right-zone">
            <div className="u-flex-1" />
            {DEV_LANE_LABEL ? (
              <div
                className="lens-header-dev-lane"
                data-hidden={hideConversationChrome ? "true" : "false"}
                title="Isolated UI test lane"
              >
                {DEV_LANE_LABEL}
              </div>
            ) : null}

            {MainHeaderRightControls && mainPane ? (
              <MainHeaderRightControls
                active={!hideConversationChrome}
                contract={mainSurfaceContract ?? undefined}
                pane={mainPane}
                paneId={mainContribution?.id ?? ""}
                slot="main"
                // mainPane mirrors the main-region tiled surface; route param
                // writes through the layout store.
                updatePaneParams={requestSurfaceParamsUpdate}
              />
            ) : null}
          </div>
        </div>

        {/* The active view's slot locks govern the side cluster: while a
            view locks the right slot closed (settings), the toggle/tabs/+
            would be one click from violating it — so they don't render. */}
        {rightLockedClosed ? null : (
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
        )}
      </div>
      {sessionDetailsModal}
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
}: {
  activeId: string | null;
  /** The region is held by an exclusive surface: window chrome, not tabs. */
  exclusive?: boolean;
  onAddPane: () => void;
  onClosePane: (pane: WorkbenchPane) => void;
  onOpenSession: () => void;
  onSelect: (id: string) => void;
  panes: WorkbenchPane[];
}) {
  return (
    <div className="lens-header-side-tabs" role={exclusive ? undefined : "tablist"}>
      <Button
        aria-selected={exclusive ? undefined : "false"}
        aria-label="Session"
        onClick={onOpenSession}
        role={exclusive ? undefined : "tab"}
        title="Session"
        variant="ghost"
      >
        <span className="lens-header-pane-tab-label">
          <Info aria-hidden="true" className="lens-shell-glyph-sm u-shrink-0" />
        </span>
      </Button>
      {panes.map((pane) => (
        <Button
          aria-selected={exclusive ? undefined : pane.id === activeId}
          key={pane.id}
          onClick={() => onSelect(pane.id)}
          role={exclusive ? undefined : "tab"}
          variant={pane.id === activeId ? "primary" : "ghost"}
        >
          <HeaderPaneTabLabel pane={pane} onClose={onClosePane} />
        </Button>
      ))}
      {exclusive ? null : (
        <IconButton
          aria-label="New pane"
          title="New pane"
          variant="ghost"
          size="icon-xs"
          className="lens-header-add-pane"
          data-testid="header-add-pane"
          onClick={onAddPane}
        >
          <Plus className="lens-shell-glyph-sm" />
        </IconButton>
      )}
    </div>
  );
}

function HeaderPaneTabLabel({
  pane,
  onClose,
}: {
  pane: WorkbenchPane;
  onClose: (pane: WorkbenchPane) => void;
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
          data-swap={closable ? "true" : "false"}
        />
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
      <span className="u-truncate">{pane.title}</span>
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
