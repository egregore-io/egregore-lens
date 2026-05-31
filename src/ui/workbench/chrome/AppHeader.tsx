import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Download,
  Info,
  ListEnd,
  Maximize2,
  MoreHorizontal,
  Play,
  Minimize2,
} from "lucide-react";
import {
  Button,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  IconButton,
  Select,
} from "@/ui/design/primitives";
import { ProviderLogo } from "@/ui/components/ProviderLogo";
import { useWindowPort } from "@/stores/workbench/windows";
import { useProfilePort } from "@/stores/ai/profiles";
import { useChatPort } from "@/stores/session/sessions";
import type { SendMode } from "@/ports";
import { useSessionChromePort } from "@/stores/session/sessionChrome";
import type { SessionDetailsResult } from "@/ports";
import { cn } from "@/lib/utils";
import { useLayoutMax } from "@/stores/workbench/layout";
import { useAppPage, type AppPage } from "@/stores/workbench/appChrome";
import { resolvePaneContribution } from "@/ui/workbench/protocol";
import { SessionDetailsModal } from "./header/SessionDetailsModal";
import { HeaderBuiltInScaffoldsPill } from "./header/HeaderScaffoldControls";
import {
  HeaderIcon,
  RailToggleIcon,
  RightPanelToggleIcon,
} from "./header/HeaderIcons";
import { MarketplaceHeaderControls } from "./header/MarketplaceHeaderControls";
import { registerExtensionPaneContributions } from "../routing/extensionPaneContributions";

registerExtensionPaneContributions();

type HeaderNavEntry =
  | { kind: "session"; sessionId: string }
  | { kind: "app"; page: AppPage }
  | { kind: "marketplace"; page: AppPage; view: unknown };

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
  const { activePage, openPage, closePage } = useAppPage();
  const windows = useWindowPort();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [sessionDetails, setSessionDetails] =
    useState<SessionDetailsResult | null>(null);
  const [marketplaceNav, setMarketplaceNav] = useState({
    activePage: null as AppPage | null,
    canGoBack: false,
    canGoForward: false,
  });
  const [globalNav, setGlobalNav] = useState({
    canGoBack: false,
    canGoForward: false,
  });
  const globalNavRef = useRef<{
    applying: boolean;
    entries: HeaderNavEntry[];
    index: number;
  }>({ applying: false, entries: [], index: -1 });
  const restoringSessionIdRef = useRef<string | null>(null);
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
    () =>
      [...Object.values(windows.slots).flat(), ...windows.floatingPanes].find(
        (pane) => pane.id === windows.activePaneId,
      ) ?? null,
    [windows.activePaneId, windows.floatingPanes, windows.slots],
  );
  const activePaneContribution = activeWorkbenchPane
    ? resolvePaneContribution(activeWorkbenchPane)
    : null;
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
  const sessionDirectory = sessionId
    ? `~/.local/share/egregore-lens/sessions/${sessionId}`
    : "No active session";
  const fallbackSessionMeta = useMemo(
    () =>
      activeSessionMeta
        ? ({ ...activeSessionMeta } as Record<string, unknown>)
        : null,
    [activeSessionMeta],
  );
  const displayedSessionMeta =
    sessionDetails?.meta && Object.keys(sessionDetails.meta).length > 0
      ? sessionDetails.meta
      : fallbackSessionMeta;
  const sideOpenChangedThisRender = previousSideOpenRef.current !== sideOpen;
  const sideHeaderClosingThisRender = previousSideOpenRef.current && !sideOpen;
  const isSideHeaderClosing =
    !sideOpen && (sideHeaderClosingThisRender || sideHeaderClosing);
  const freezeSideHeader = sideOpenChangedThisRender || sideHeaderTransitioning;

  const publishGlobalNavState = useCallback(() => {
    const history = globalNavRef.current;
    setGlobalNav({
      canGoBack: history.index > 0,
      canGoForward:
        history.index >= 0 && history.index < history.entries.length - 1,
    });
  }, []);

  const recordGlobalNavEntry = useCallback(
    (entry: HeaderNavEntry) => {
      const history = globalNavRef.current;
      if (history.applying) {
        history.applying = false;
        publishGlobalNavState();
        return;
      }
      const current = history.entries[history.index];
      if (current && headerNavEntriesEqual(current, entry)) {
        publishGlobalNavState();
        return;
      }
      history.entries = [...history.entries.slice(0, history.index + 1), entry];
      history.index = history.entries.length - 1;
      publishGlobalNavState();
    },
    [publishGlobalNavState],
  );

  useEffect(() => {
    if (!activePage) return;
    closeSideAndDockInstantly();
  }, [activePage, closeSideAndDockInstantly]);

  useEffect(() => {
    if (activePage || !sessionId) return;
    const restoringSessionId = restoringSessionIdRef.current;
    if (restoringSessionId && restoringSessionId !== sessionId) return;
    restoringSessionIdRef.current = null;
    recordGlobalNavEntry({ kind: "session", sessionId });
  }, [activePage, recordGlobalNavEntry, sessionId]);

  useEffect(() => {
    if (!activePage) {
      setMarketplaceNav({
        activePage: null,
        canGoBack: false,
        canGoForward: false,
      });
      return;
    }
    if (activePage !== "profiles" && activePage !== "scaffolds") {
      recordGlobalNavEntry({ kind: "app", page: activePage });
    }
    const updateNavState = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const page = event.detail?.activePage;
      const activeMarketplacePage =
        page === "profiles" || page === "scaffolds" ? page : null;
      setMarketplaceNav({
        activePage: activeMarketplacePage,
        canGoBack: Boolean(event.detail?.canGoBack),
        canGoForward: Boolean(event.detail?.canGoForward),
      });
      if (activeMarketplacePage) {
        recordGlobalNavEntry({
          kind: "marketplace",
          page: activeMarketplacePage,
          view: event.detail?.view ?? { kind: "catalog" },
        });
      }
    };
    window.addEventListener("lens:marketplace-nav-state", updateNavState);
    return () => {
      window.removeEventListener("lens:marketplace-nav-state", updateNavState);
    };
  }, [activePage, recordGlobalNavEntry]);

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

  const navigateGlobalHistory = useCallback(
    (delta: -1 | 1) => {
      const history = globalNavRef.current;
      const nextIndex = history.index + delta;
      const target = history.entries[nextIndex];
      if (!target) {
        publishGlobalNavState();
        return;
      }
      history.index = nextIndex;
      history.applying = true;
      publishGlobalNavState();
      if (target.kind === "session") {
        restoringSessionIdRef.current = target.sessionId;
        closePage();
        void loadSession(target.sessionId).catch(() => {
          restoringSessionIdRef.current = null;
          history.index -= delta;
          history.applying = false;
          publishGlobalNavState();
        });
        return;
      }
      openPage(target.page, { kind: "catalog" });
      if (target.kind === "app") return;
      window.requestAnimationFrame(() => {
        window.dispatchEvent(
          new CustomEvent("lens:marketplace-restore", {
            detail: { tab: target.page, view: target.view },
          }),
        );
      });
    },
    [closePage, loadSession, openPage, publishGlobalNavState],
  );

  const openSessionDetails = useCallback(() => {
    setDetailsOpen(true);
  }, []);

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

  useEffect(() => {
    if (!detailsOpen) return;
    let cancelled = false;

    setSessionDetails(
      fallbackSessionMeta
        ? {
            session_id: sessionId,
            directory: sessionId ? sessionDirectory : null,
            exists: false,
            meta: fallbackSessionMeta,
          }
        : null,
    );
    loadSessionDetails(sessionId)
      .then((details) => {
        if (!cancelled) {
          setSessionDetails({
            ...details,
            meta:
              details.meta && Object.keys(details.meta).length > 0
                ? details.meta
                : fallbackSessionMeta,
          });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSessionDetails({
            session_id: sessionId,
            directory: sessionId ? sessionDirectory : null,
            exists: false,
            meta: fallbackSessionMeta,
          });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    detailsOpen,
    fallbackSessionMeta,
    loadSessionDetails,
    sessionDirectory,
    sessionId,
  ]);

  const sessionDetailsModal = (
    <SessionDetailsModal
      open={detailsOpen}
      onClose={() => setDetailsOpen(false)}
      sessionId={sessionDetails?.session_id ?? sessionId}
      sessionDirectory={sessionDetails?.directory ?? sessionDirectory}
      sessionMeta={displayedSessionMeta}
      rawRequestCount={sessionDetails?.raw_request_count ?? null}
      rawRequestsPath={sessionDetails?.raw_requests_path ?? null}
    />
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
            <div className="lens-header-pill-group">
              <HeaderIcon
                title={railOpen ? "Hide sidebar" : "Show sidebar"}
                onClick={toggleRail}
                active={railOpen}
              >
                <RailToggleIcon open={railOpen} />
              </HeaderIcon>
              <HeaderIcon
                title="Back"
                disabled={!globalNav.canGoBack}
                onClick={() => navigateGlobalHistory(-1)}
              >
                <ChevronLeft className="size-3.5" />
              </HeaderIcon>
              <HeaderIcon
                title="Forward"
                disabled={!globalNav.canGoForward}
                onClick={() => navigateGlobalHistory(1)}
              >
                <ChevronRight className="size-3.5" />
              </HeaderIcon>
            </div>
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
          <div className="lens-header-pill-group">
            <HeaderIcon
              title={railOpen ? "Hide sidebar" : "Show sidebar"}
              onClick={toggleRail}
              active={railOpen}
            >
              <RailToggleIcon open={railOpen} />
            </HeaderIcon>
            <HeaderIcon
              title="Back"
              disabled={!globalNav.canGoBack}
              onClick={() => navigateGlobalHistory(-1)}
            >
              <ChevronLeft className="size-3.5" />
            </HeaderIcon>
            <HeaderIcon
              title="Forward"
              disabled={!globalNav.canGoForward}
              onClick={() => navigateGlobalHistory(1)}
            >
              <ChevronRight className="size-3.5" />
            </HeaderIcon>
          </div>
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
          <div
            className={`lens-header-pill-group lens-header-model-group pointer-events-auto mr-3 min-w-0 shrink items-center gap-1 overflow-hidden ${
              hideConversationChrome ? "hidden" : "flex"
            }`}
          >
            <IconButton
              type="button"
              title={
                canContinueSession
                  ? "Continue interrupted turn"
                  : "No interrupted turn to continue"
              }
              disabled={!canContinueSession}
              variant="ghost"
              size="icon-xs"
              onClick={() => {
                void continueSession();
              }}
              className="lens-header-button flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
            >
              <Play className="size-3.5" />
            </IconButton>

            <HeaderProjectionModeButton />
            <ModelChip />
            <HeaderApiModeSelect />
          </div>
          <HeaderBuiltInScaffoldsPill hidden={hideConversationChrome} />
        </div>

        {/* Side controls mirror the side drawer shape while the workbench owns
          the actual tab strip and pane rendering. */}
        <div
          aria-hidden={!sideOpen && !freezeSideHeader}
          data-freezing={freezeSideHeader ? "true" : undefined}
          data-side-closing={isSideHeaderClosing ? "true" : undefined}
          className={`lens-header-side-slot ${
            freezeSideHeader ? "pointer-events-none" : "pointer-events-auto"
          } flex h-full min-w-0 shrink-0 items-center justify-end overflow-hidden bg-transparent`}
          style={{ width: sideHeaderWidth, minWidth: sideHeaderMinWidth }}
        >
          <div className="lens-header-side-content flex h-full min-w-0 items-center justify-end">
            <div
              className={`h-full min-w-0 flex-1 items-center overflow-hidden pl-1 ${
                sideOpen || freezeSideHeader ? "flex" : "hidden"
              }`}
            />
            {sideOpen || freezeSideHeader ? (
              <div className="lens-header-pill-group flex shrink-0 items-center gap-1">
                <HeaderIcon
                  title={
                    sideIsMaximized
                      ? "Restore side panel"
                      : "Maximize side panel"
                  }
                  onClick={() => toggle("side")}
                >
                  {sideIsMaximized ? (
                    <Minimize2 className="size-3.5" />
                  ) : (
                    <Maximize2 className="size-3.5" />
                  )}
                </HeaderIcon>
                <HeaderIcon title="Hide side panel" onClick={toggleSide}>
                  <RightPanelToggleIcon open={sideOpen} />
                </HeaderIcon>
              </div>
            ) : (
              <div className="lens-header-pill-group flex shrink-0 items-center">
                <HeaderIcon title="Show side panel" onClick={toggleSide}>
                  <RightPanelToggleIcon open={sideOpen} />
                </HeaderIcon>
              </div>
            )}
          </div>
        </div>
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

function ModelChip() {
  const profilePort = useProfilePort();
  const { activeProfile, profiles } = profilePort;
  const provider = activeProfile?.bundle.provider ?? null;
  const label = activeProfile?.bundle.name || activeProfile?.profile_id || "—";
  const activeId = activeProfile?.profile_id ?? null;

  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (open) void profilePort.refreshProfiles();
      }}
    >
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          title={
            activeProfile
              ? `${label}${provider ? ` · ${provider}` : ""}. Click to switch profile.`
              : "No active profile. Click to pick one."
          }
          variant="ghost"
          size="xs"
          className="lens-header-chip flex h-6 min-w-0 max-w-[220px] items-center gap-1.5 rounded-md px-1.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {provider ? (
            <ProviderLogo providerKey={provider} size={14} />
          ) : (
            <span className="flex size-3.5 items-center justify-center text-foreground">
              ◆
            </span>
          )}
          <span className="min-w-0 flex-1 truncate">{label}</span>
          <ChevronDown className="size-3 shrink-0" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-64">
        {profiles.length === 0 && (
          <DropdownMenuItem disabled>No profiles</DropdownMenuItem>
        )}
        {profiles.map((profile) => (
          <DropdownMenuCheckboxItem
            key={profile.id}
            checked={profile.id === activeId}
            onCheckedChange={() => {
              if (profile.id !== activeId)
                void profilePort.switchProfile(profile.id);
            }}
          >
            <div className="flex min-w-0 items-center gap-2">
              <span className="flex size-4 shrink-0 items-center justify-center">
                <ProviderLogo providerKey={profile.provider} size={14} />
              </span>
              <span className="flex min-w-0 flex-col">
                <span className="truncate text-sm">{profile.name}</span>
                <span className="truncate text-[10px] text-muted-foreground">
                  {profile.provider || "No model selected"}
                </span>
              </span>
            </div>
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const API_MODE_HINTS: Record<SendMode, string> = {
  call: "events · async full turn",
  stream: "events · async full turn · tool-safe",
};

function HeaderApiModeSelect() {
  const chat = useChatPort();
  return (
    <label
      className="lens-header-select flex h-6 w-[4.4rem] shrink-0 items-center overflow-hidden rounded-md border border-transparent bg-transparent text-[11px] text-muted-foreground hover:border-border hover:bg-accent hover:text-foreground"
      title={`API mode · ${API_MODE_HINTS[chat.apiMode]}`}
    >
      <Select
        value={chat.apiMode}
        disabled={chat.inFlight}
        onChange={(event) =>
          void chat.setApiMode(event.target.value as SendMode)
        }
        className="h-6 w-full cursor-pointer appearance-none bg-transparent px-1.5 text-center text-inherit outline-none disabled:cursor-not-allowed disabled:opacity-60"
      >
        {(Object.keys(API_MODE_HINTS) as SendMode[]).map((mode) => (
          <option key={mode} value={mode} title={API_MODE_HINTS[mode]}>
            {mode}
          </option>
        ))}
      </Select>
    </label>
  );
}

function HeaderProjectionModeButton() {
  const chat = useChatPort();
  const showingCurrentHead = chat.chatProjectionMode === "current_surface";
  const nextMode = showingCurrentHead ? "activity_surface" : "current_surface";

  return (
    <IconButton
      type="button"
      title={
        showingCurrentHead
          ? "Showing current head projection. Click to show activity projection."
          : "Show current head projection"
      }
      aria-pressed={showingCurrentHead}
      disabled={!chat.sessionId || chat.chatHydrationStatus === "pact"}
      variant="ghost"
      size="icon-xs"
      onClick={() => chat.setChatProjectionMode(nextMode)}
      className={cn(
        "lens-header-button flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40",
        showingCurrentHead && "bg-accent text-foreground",
      )}
    >
      <ListEnd className="size-3.5" />
    </IconButton>
  );
}

function preferredNumber(
  a: number | null | undefined,
  b: number | null | undefined,
): number | null {
  if (typeof a === "number" && Number.isFinite(a)) return a;
  if (typeof b === "number" && Number.isFinite(b)) return b;
  return null;
}

function headerNavEntriesEqual(
  left: HeaderNavEntry,
  right: HeaderNavEntry,
): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "session") {
    return right.kind === "session" && left.sessionId === right.sessionId;
  }
  if (left.kind === "app") {
    return right.kind === "app" && left.page === right.page;
  }
  return (
    right.kind === "marketplace" &&
    left.page === right.page &&
    JSON.stringify(left.view) === JSON.stringify(right.view)
  );
}
