import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type SVGProps,
} from "react";
import { createPortal } from "react-dom";
import {
  Blocks,
  Bot,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  FileText,
  Info,
  ListEnd,
  ListTodo,
  Maximize2,
  MoreHorizontal,
  Pin,
  Play,
  Minimize2,
  Settings,
  SquareTerminal,
  X,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { ProviderLogo } from "@/components/ProviderLogo";
import { TaskListCard } from "@/scaffolds/task_list/TaskListSurface";
import { getExtensionSurface } from "@/stores/extensions";
import { useWindowPort } from "@/stores/windows";
import { requestPaneActivation } from "@/workbench/routing";
import {
  getSessionDetails,
  setStepSimulatorRuntimeMode,
  type ProfileMeta,
  type SendMode,
  type SessionDetailsResult,
} from "@/lib/ipc";
import { useWorkspace } from "@/workspace/WorkspaceProvider";
import { useWorkspaceScaffoldPort } from "@/stores/scaffolds";
import { cn } from "@/lib/utils";
import type { InternalNotesState, NoteBlock } from "@/lib/types";
import { useLayoutMax } from "./LayoutMaxContext";
import { useAppPage, type AppPage } from "./AppPageContext";
import { useStepSimulatorMode } from "@/stores/sessions/stepSimulatorMode";
import type { WorkbenchPane } from "@/workbench/protocol";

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

function CodexPanelFrameIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden="true"
      {...props}
    >
      <path
        d="M16.835 8.66301C16.835 7.71885 16.8347 7.05065 16.792 6.52824C16.7605 6.14232 16.7073 5.86904 16.6299 5.65227L16.5439 5.45207C16.32 5.01264 15.9796 4.64498 15.5615 4.3886L15.3779 4.28606C15.1308 4.16013 14.8165 4.08006 14.3018 4.03801C13.7794 3.99533 13.1112 3.99504 12.167 3.99504H7.83301C6.88885 3.99504 6.22065 3.99533 5.69824 4.03801C5.31232 4.06954 5.03904 4.12266 4.82227 4.20012L4.62207 4.28606C4.18264 4.50996 3.81498 4.85035 3.55859 5.26848L3.45605 5.45207C3.33013 5.69922 3.25006 6.01354 3.20801 6.52824C3.16533 7.05065 3.16504 7.71885 3.16504 8.66301V11.3271C3.16504 12.2712 3.16533 12.9394 3.20801 13.4618C3.25006 13.9766 3.33013 14.2909 3.45605 14.538L3.55859 14.7216C3.81498 15.1397 4.18266 15.4801 4.62207 15.704L4.82227 15.79C5.03904 15.8674 5.31234 15.9205 5.69824 15.9521C6.22065 15.9947 6.88885 15.995 7.83301 15.995H12.167C13.1112 15.995 13.7794 15.9947 14.3018 15.9521C14.8164 15.91 15.1308 15.8299 15.3779 15.704L15.5615 15.6015C15.9797 15.3451 16.32 14.9774 16.5439 14.538L16.6299 14.3378C16.7074 14.121 16.7605 13.8478 16.792 13.4618C16.8347 12.9394 16.835 12.2712 16.835 11.3271V8.66301ZM5.00195 13.3329V6.66692C5.00195 6.29965 5.29972 6.00188 5.66699 6.00188C6.03412 6.00204 6.33203 6.29975 6.33203 6.66692V13.3329C6.33203 13.7001 6.03412 13.9978 5.66699 13.998C5.29972 13.998 5.00195 13.7002 5.00195 13.3329ZM18.165 11.3271C18.165 12.2493 18.1653 12.9811 18.1172 13.5702C18.0745 14.0924 17.9916 14.5472 17.8125 14.9648L17.7295 15.1415C17.394 15.8 16.8834 16.3511 16.2568 16.7353L15.9814 16.8896C15.5157 17.1268 15.0069 17.2285 14.4102 17.2773C13.821 17.3254 13.0893 17.3251 12.167 17.3251H7.83301C6.91071 17.3251 6.17898 17.3254 5.58984 17.2773C5.06757 17.2346 4.61294 17.1508 4.19531 16.9716L4.01855 16.8896C3.36014 16.5541 2.80898 16.0434 2.4248 15.4169L2.27051 15.1415C2.03328 14.6758 1.93158 14.167 1.88281 13.5702C1.83468 12.9811 1.83496 12.2493 1.83496 11.3271V8.66301C1.83496 7.74072 1.83468 7.00898 1.88281 6.41985C1.93157 5.82309 2.03329 5.31432 2.27051 4.84856L2.4248 4.57317C2.80898 3.94666 3.36012 3.436 4.01855 3.10051L4.19531 3.0175C4.61285 2.83843 5.06771 2.75548 5.58984 2.71281C6.17898 2.66468 6.91071 2.66496 7.83301 2.66496H12.167C13.0893 2.66496 13.821 2.66468 14.4102 2.71281C15.0069 2.76157 15.5157 2.86329 15.9814 3.10051L16.2568 3.25481C16.8833 3.63898 17.394 4.19012 17.7295 4.84856L17.8125 5.02531C17.9916 5.44285 18.0745 5.89771 18.1172 6.41985C18.1653 7.00898 18.165 7.74072 18.165 8.66301V11.3271Z"
        fill="currentColor"
      />
    </svg>
  );
}

function CodexPanelFilledIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden="true"
      {...props}
    >
      <path
        d="M6.83496 3.99992C6.38353 4.00411 6.01421 4.0122 5.69824 4.03801C5.31232 4.06954 5.03904 4.12266 4.82227 4.20012L4.62207 4.28606C4.18264 4.50996 3.81498 4.85035 3.55859 5.26848L3.45605 5.45207C3.33013 5.69922 3.25006 6.01354 3.20801 6.52824C3.16533 7.05065 3.16504 7.71885 3.16504 8.66301V11.3271C3.16504 12.2712 3.16533 12.9394 3.20801 13.4618C3.25006 13.9766 3.33013 14.2909 3.45605 14.538L3.55859 14.7216C3.81498 15.1397 4.18266 15.4801 4.62207 15.704L4.82227 15.79C5.03904 15.8674 5.31234 15.9205 5.69824 15.9521C6.01398 15.9779 6.383 15.986 6.83398 15.9902L6.83496 3.99992ZM18.165 11.3271C18.165 12.2493 18.1653 12.9811 18.1172 13.5702C18.0745 14.0924 17.9916 14.5472 17.8125 14.9648L17.7295 15.1415C17.394 15.8 16.8834 16.3511 16.2568 16.7353L15.9814 16.8896C15.5157 17.1268 15.0069 17.2285 14.4102 17.2773C13.821 17.3254 13.0893 17.3251 12.167 17.3251H7.83301C6.91071 17.3251 6.17898 17.3254 5.58984 17.2773C5.06757 17.2346 4.61294 17.1508 4.19531 16.9716L4.01855 16.8896C3.36014 16.5541 2.80898 16.0434 2.4248 15.4169L2.27051 15.1415C2.03328 14.6758 1.93158 14.167 1.88281 13.5702C1.83468 12.9811 1.83496 12.2493 1.83496 11.3271V8.66301C1.83496 7.74072 1.83468 7.00898 1.88281 6.41985C1.93157 5.82309 2.03329 5.31432 2.27051 4.84856L2.4248 4.57317C2.80898 3.94666 3.36012 3.436 4.01855 3.10051L4.19531 3.0175C4.61285 2.83843 5.06771 2.75548 5.58984 2.71281C6.17898 2.66468 6.91071 2.66496 7.83301 2.66496H12.167C13.0893 2.66496 13.821 2.66468 14.4102 2.71281C15.0069 2.76157 15.5157 2.86329 15.9814 3.10051L16.2568 3.25481C16.8833 3.63898 17.394 4.19012 17.7295 4.84856L17.8125 5.02531C17.9916 5.44285 18.0745 5.89771 18.1172 6.41985C18.1653 7.00898 18.165 7.74072 18.165 8.66301V11.3271ZM8.16406 15.995H12.167C13.1112 15.995 13.7794 15.9947 14.3018 15.9521C14.8164 15.91 15.1308 15.8299 15.3779 15.704L15.5615 15.6015C15.9797 15.3451 16.32 14.9774 16.5439 14.538L16.6299 14.3378C16.7074 14.121 16.7605 13.8478 16.792 13.4618C16.8347 12.9394 16.835 12.2712 16.835 11.3271V8.66301C16.835 7.71885 16.8347 7.05065 16.792 6.52824C16.7605 6.14232 16.7073 5.86904 16.6299 5.65227L16.5439 5.45207C16.32 5.01264 15.9796 4.64498 15.5615 4.3886L15.3779 4.28606C15.1308 4.16013 14.8165 4.08006 14.3018 4.03801C13.7794 3.99533 13.1112 3.99504 12.167 3.99504H8.16406C8.16407 3.99667 8.16504 3.99829 8.16504 3.99992L8.16406 15.995Z"
        fill="currentColor"
      />
    </svg>
  );
}

function RailToggleIcon({ open }: { open: boolean }) {
  const Icon = open ? CodexPanelFrameIcon : CodexPanelFilledIcon;
  return <Icon className="size-4" />;
}

function RightPanelToggleIcon({ open }: { open: boolean }) {
  const Icon = open ? CodexPanelFilledIcon : CodexPanelFrameIcon;
  return <Icon className="size-4 rotate-180" />;
}

export function AppHeader() {
  const { snapshot, sessionId, activeSessionMeta, actions, activeProfile, profiles, inFlight } =
    useWorkspace();
  const { activePage, openPage, closePage } = useAppPage();
  const windows = useWindowPort();
  const [stepSimulatorEnabled, setStepSimulatorEnabled] = useStepSimulatorMode();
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
      [
        ...Object.values(windows.slots).flat(),
        ...windows.floatingPanes,
      ].find((pane) => pane.id === windows.activePaneId) ?? null,
    [windows.activePaneId, windows.floatingPanes, windows.slots],
  );
  const activeExtensionPane =
    activeWorkbenchPane?.kind === "extension" ? activeWorkbenchPane : null;
  const canContinueSession = Boolean(
    sessionId && !inFlight && !activeSessionMeta?.is_running && activeSessionMeta?.awaiting_assistant,
  );
  const cycleNumber = preferredNumber(
    activeSessionMeta?.current_cycle,
    snapshot?.episode,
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
        void actions.loadSession(target.sessionId).catch(() => {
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
    [actions, closePage, openPage, publishGlobalNavState],
  );

  const openSessionDetails = useCallback(() => {
    setDetailsOpen(true);
  }, []);

  const toggleStepSimulator = useCallback(() => {
    const next = !stepSimulatorEnabled;
    setStepSimulatorEnabled(next);
    void setStepSimulatorRuntimeMode(next, sessionId).catch(() => {
      setStepSimulatorEnabled(!next);
    });
  }, [
    sessionId,
    setStepSimulatorEnabled,
    stepSimulatorEnabled,
  ]);

  const emitMarketplaceEvent = useCallback(
    (name: string, detail?: Record<string, unknown>) => {
      if (typeof window === "undefined") return;
      const fire = () => window.dispatchEvent(new CustomEvent(name, { detail }));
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
      await actions.switchProfile(profileId);
    },
    [actions],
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
    getSessionDetails(sessionId)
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
  }, [detailsOpen, fallbackSessionMeta, sessionDirectory, sessionId]);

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
    const showActionBoardDrawerControls = false;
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
              onProfileSelect={(profileId) => void switchMarketplaceProfile(profileId)}
            />
          </div>

          <div
            aria-hidden={!(showExtensionSideTabs || showActionBoardDrawerControls)}
            className={`lens-header-side-slot ${
              showExtensionSideTabs || showActionBoardDrawerControls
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
              {showActionBoardDrawerControls && sideOpen ? (
                <div className="lens-header-pill-group flex shrink-0 items-center gap-1">
                  <HeaderIcon title="Hide side drawer" onClick={toggleSide}>
                    <RightPanelToggleIcon open={sideOpen} />
                  </HeaderIcon>
                </div>
              ) : null}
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
          {activeExtensionPane ? (
            <ExtensionSurfaceHeaderControls
              pane={activeExtensionPane}
              updateParams={(params) =>
                windows.updatePaneParams(activeExtensionPane.id, params)
              }
            />
          ) : (
            <>
              <span className="truncate font-medium">{sessionTitle}</span>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    title="Conversation menu"
                    className="lens-header-button flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    <MoreHorizontal className="size-3.5" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  <DropdownMenuItem disabled>
                    <Download className="mr-2 size-3.5" />
                    Export conversation
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    onSelect={toggleStepSimulator}
                  >
                    <Bot className="mr-2 size-3.5" />
                    {stepSimulatorEnabled ? "Disable step simulator" : "Step simulator"}
                  </DropdownMenuItem>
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
          <button
            type="button"
            title={
              canContinueSession
                ? "Continue interrupted turn"
                : "No interrupted turn to continue"
            }
            disabled={!canContinueSession}
            onClick={() => {
              void actions.continueSession();
            }}
            className="lens-header-button flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
          >
            <Play className="size-3.5" />
          </button>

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

function MarketplaceHeaderControls({
  activePage,
  activeProfileId,
  activeProfileName,
  profiles,
  onManage,
  onNavigate,
  onProfileSelect,
}: {
  activePage: AppPage;
  activeProfileId: string;
  activeProfileName: string;
  profiles: ProfileMeta[];
  onManage: () => void;
  onNavigate: (page: AppPage) => void;
  onProfileSelect: (profileId: string) => void;
}) {
  const hasActiveProfile = profiles.some(
    (profile) => profile.id === activeProfileId,
  );
  const showMarketplaceNavigation =
    activePage === "profiles" || activePage === "scaffolds";

  return (
    <div className="flex h-full min-w-0 flex-1 items-center gap-2 overflow-hidden">
      {showMarketplaceNavigation ? (
        <MarketplaceHeaderNavigation
          activePage={activePage}
          onNavigate={onNavigate}
        />
      ) : null}

      <div className="min-w-2 flex-1" />

      <div className="flex min-w-0 shrink items-center gap-2">
        <button
          type="button"
          className="lens-header-chip flex shrink-0 items-center gap-1.5 rounded-md px-2 font-medium text-foreground hover:bg-accent"
          onClick={onManage}
          title="Manage marketplace"
        >
          <Settings className="size-3.5" />
          <span>Manage</span>
        </button>

        <label className="relative hidden min-w-0 shrink items-center sm:flex">
          <select
            value={activeProfileId}
            onChange={(event) => onProfileSelect(event.target.value)}
            className="lens-header-select w-[clamp(8rem,18vw,15rem)] max-w-full appearance-none border bg-secondary px-2 pr-7 text-muted-foreground outline-none hover:text-foreground focus:border-ring disabled:opacity-60"
            disabled={profiles.length === 0}
            title="Egregore profile"
          >
            {profiles.length === 0 ? (
              <option value={activeProfileId}>{activeProfileName}</option>
            ) : (
              <>
                {activeProfileId && !hasActiveProfile && (
                  <option value={activeProfileId}>{activeProfileName}</option>
                )}
                {profiles.map((profile) => (
                  <option key={profile.id} value={profile.id}>
                    {profile.name}
                  </option>
                ))}
              </>
            )}
          </select>
          <ChevronDown className="pointer-events-none absolute right-2 size-3.5 text-muted-foreground" />
        </label>
      </div>
    </div>
  );
}

function ExtensionSurfaceHeaderControls({
  pane,
  updateParams,
}: {
  pane: WorkbenchPane;
  updateParams: (params: Record<string, unknown>) => void;
}) {
  const match =
    pane.extensionId && pane.surfaceId
      ? getExtensionSurface(pane.extensionId, pane.surfaceId)
      : null;
  const HeaderControls = match?.surface.HeaderControls;
  if (HeaderControls) {
    return <HeaderControls pane={pane} updateParams={updateParams} />;
  }
  const Icon = match?.extension.Icon ?? Blocks;
  const label = match?.surface.label ?? match?.extension.name ?? "Extension";

  return (
    <div className="flex h-full min-w-0 flex-1 items-center overflow-hidden">
      <div className="min-w-0 flex-1" />
      <div
        className="lens-header-chip flex min-w-0 shrink items-center gap-1.5 rounded-md px-2 text-muted-foreground"
        title={label}
      >
        <Icon className="size-3.5 shrink-0" />
        <span className="truncate">{label}</span>
      </div>
    </div>
  );
}

function MarketplaceHeaderNavigation({
  activePage,
  onNavigate,
}: {
  activePage: AppPage;
  onNavigate: (page: AppPage) => void;
}) {
  return (
    <nav
      aria-label="Profile sections"
      className="lens-header-pill-group shrink-0"
    >
      <MarketplaceHeaderNavigationItem
        active={activePage === "profiles"}
        icon={<Bot className="size-3.5" />}
        label="Profiles"
        onClick={() => onNavigate("profiles")}
      />
      <MarketplaceHeaderNavigationItem
        active={activePage === "scaffolds"}
        icon={<Blocks className="size-3.5" />}
        label="Scaffolds"
        onClick={() => onNavigate("scaffolds")}
      />
    </nav>
  );
}

function MarketplaceHeaderNavigationItem({
  active,
  icon,
  label,
  onClick,
}: {
  active: boolean;
  icon: ReactNode;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={`lens-header-chip flex items-center gap-1.5 px-2 transition-colors ${
        active
          ? "bg-background text-foreground shadow-sm"
          : "text-muted-foreground hover:bg-accent hover:text-foreground"
      }`}
    >
      {icon}
      <span>{label}</span>
    </button>
  );
}

function SessionDetailsModal({
  open,
  onClose,
  sessionId,
  sessionDirectory,
  sessionMeta,
  rawRequestCount,
  rawRequestsPath,
}: {
  open: boolean;
  onClose: () => void;
  sessionId: string | null;
  sessionDirectory: string;
  sessionMeta: Record<string, unknown> | null;
  rawRequestCount: number | null;
  rawRequestsPath: string | null;
}) {
  const [copiedSessionId, setCopiedSessionId] = useState(false);

  useEffect(() => {
    if (!open) setCopiedSessionId(false);
  }, [open]);

  const copySessionId = useCallback(() => {
    if (!sessionId) return;
    void copyTextToClipboard(sessionId).then(() => {
      setCopiedSessionId(true);
      window.setTimeout(() => setCopiedSessionId(false), 1400);
    });
  }, [sessionId]);

  useEffect(() => {
    if (!open) return;

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose, open]);

  if (!open || typeof document === "undefined") return null;
  const visibleSessionMetaEntries = sessionMeta
    ? Object.entries(sessionMeta)
        .filter(([key]) => !isHiddenSessionDetailMetaKey(key))
        .sort(([left], [right]) => left.localeCompare(right))
    : [];

  return createPortal(
    <div
      aria-labelledby="session-details-title"
      aria-modal="true"
      className="lens-modal-overlay fixed inset-0 z-[100] flex items-center justify-center px-4"
      role="dialog"
      onMouseDown={onClose}
    >
      <div
        className="lens-modal-panel flex max-h-[82vh] w-full max-w-2xl flex-col border border-border bg-popover p-4 text-sm text-popover-foreground"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="flex shrink-0 items-center justify-between gap-3">
          <h2 id="session-details-title" className="font-medium">
            Session details
          </h2>
          <button
            type="button"
            aria-label="Close details"
            className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={onClose}
          >
            <X className="size-4" />
          </button>
        </div>

        <div className="mt-4 max-h-[38vh] shrink-0 overflow-auto rounded-md border border-border">
          <SessionDetailRow
            label="Session ID"
            value={sessionId ?? "No active session"}
            action={
              sessionId ? (
                <button
                  type="button"
                  aria-label="Copy session ID"
                  title="Copy session ID"
                  className="flex size-7 shrink-0 items-center justify-center rounded-md border border-border/80 text-muted-foreground hover:bg-accent hover:text-foreground"
                  onClick={copySessionId}
                >
                  {copiedSessionId ? (
                    <Check className="size-3.5" />
                  ) : (
                    <Copy className="size-3.5" />
                  )}
                </button>
              ) : null
            }
          />
          <SessionDetailRow label="Directory" value={sessionDirectory} />
          <SessionDetailRow
            label="AI outbound requests"
            value={formatSessionMetaValue(
              sessionMeta?.outbound_ai_request_count ?? 0,
            )}
          />
          <SessionDetailRow
            label="Provider method calls"
            value={formatSessionMetaValue(
              sessionMeta?.provider_request_count ?? 0,
            )}
          />
          <SessionDetailRow
            label="Raw request rows"
            value={rawRequestCount == null ? "-" : String(rawRequestCount)}
          />
          {(rawRequestsPath ?? stringFromSessionMeta(sessionMeta, "raw_requests_path") ?? stringFromSessionMeta(sessionMeta, "provider_requests_path")) ? (
            <SessionDetailRow
              label="Raw requests"
              value={
                rawRequestsPath ??
                stringFromSessionMeta(sessionMeta, "raw_requests_path") ??
                stringFromSessionMeta(sessionMeta, "provider_requests_path") ??
                "-"
              }
            />
          ) : null}
        </div>

        <div className="mt-3 min-h-0 flex-1 overflow-auto rounded-md border border-border">
          {visibleSessionMetaEntries.length > 0 ? (
            <div className="divide-y divide-border">
              {visibleSessionMetaEntries.map(([key, value]) => (
                <SessionDetailRow
                  key={key}
                  label={key}
                  value={value}
                />
              ))}
            </div>
          ) : (
            <div className="px-3 py-3 text-muted-foreground">
              No session meta found.
            </div>
          )}
        </div>

        <div className="mt-4 flex shrink-0 justify-end">
          <button
            type="button"
            className="rounded-md border border-border px-3 py-1.5 text-sm hover:bg-accent hover:text-foreground"
            onClick={onClose}
          >
            Close
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function SessionDetailRow({
  label,
  value,
  action,
}: {
  label: string;
  value: unknown;
  action?: ReactNode;
}) {
  return (
    <div className="grid gap-1 px-3 py-2 sm:grid-cols-[9rem_minmax(0,1fr)] sm:gap-3">
      <div className="min-w-0 break-all text-muted-foreground">{label}</div>
      <div className="flex min-w-0 items-start gap-2">
        <div className="min-w-0 flex-1">
          <SessionDetailValue value={value} />
        </div>
        {action}
      </div>
    </div>
  );
}

function SessionDetailValue({ value }: { value: unknown }) {
  const parsed = parseCollapsibleJsonValue(value);
  if (parsed.collapsible) {
    return (
      <details className="min-w-0 rounded border border-border/70 bg-background/40">
        <summary className="cursor-pointer select-none px-2 py-1 font-mono text-xs text-muted-foreground hover:text-foreground">
          {parsed.summary}
        </summary>
        <pre className="max-h-80 overflow-auto border-t border-border/70 px-2 py-1.5 font-mono text-xs text-foreground">
          {parsed.text}
        </pre>
      </details>
    );
  }

  return (
    <div className="min-w-0 select-all whitespace-pre-wrap break-all font-mono text-xs text-foreground">
      {formatSessionMetaValue(value)}
    </div>
  );
}

function parseCollapsibleJsonValue(value: unknown): {
  collapsible: boolean;
  summary: string;
  text: string;
} {
  let parsed = value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
      return { collapsible: false, summary: "", text: "" };
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { collapsible: false, summary: "", text: "" };
    }
  }

  if (Array.isArray(parsed)) {
    return {
      collapsible: true,
      summary: `Array (${parsed.length})`,
      text: JSON.stringify(parsed, null, 2),
    };
  }

  if (parsed != null && typeof parsed === "object") {
    const keys = Object.keys(parsed as Record<string, unknown>);
    return {
      collapsible: true,
      summary: `Object (${keys.length} ${keys.length === 1 ? "key" : "keys"})`,
      text: JSON.stringify(parsed, null, 2),
    };
  }

  return { collapsible: false, summary: "", text: "" };
}

function formatSessionMetaValue(value: unknown): string {
  if (value == null) return "null";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

async function copyTextToClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "true");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  document.execCommand("copy");
  textarea.remove();
}

function stringFromSessionMeta(
  meta: Record<string, unknown> | null,
  key: string,
): string | null {
  const value = meta?.[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function isHiddenSessionDetailMetaKey(key: string): boolean {
  const normalized = key.toLowerCase();
  return (
    normalized === "instructions" ||
    normalized.endsWith("_instructions") ||
    normalized === "profile_snapshot" ||
    normalized === "profiles_snapshot"
  );
}

function ModelChip() {
  const { activeProfile, profiles, actions } = useWorkspace();
  const provider = activeProfile?.bundle.provider ?? null;
  const label = activeProfile?.bundle.name || activeProfile?.profile_id || "—";
  const activeId = activeProfile?.profile_id ?? null;

  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (open) void actions.refreshProfiles();
      }}
    >
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          title={
            activeProfile
              ? `${label}${provider ? ` · ${provider}` : ""}. Click to switch profile.`
              : "No active profile. Click to pick one."
          }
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
        </button>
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
              if (profile.id !== activeId) void actions.switchProfile(profile.id);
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
  const { apiMode, inFlight, actions } = useWorkspace();
  return (
    <label
      className="lens-header-select flex h-6 w-[4.4rem] shrink-0 items-center overflow-hidden rounded-md border border-transparent bg-transparent text-[11px] text-muted-foreground hover:border-border hover:bg-accent hover:text-foreground"
      title={`API mode · ${API_MODE_HINTS[apiMode]}`}
    >
      <select
        value={apiMode}
        disabled={inFlight}
        onChange={(event) => void actions.setApiMode(event.target.value as SendMode)}
        className="h-6 w-full cursor-pointer appearance-none bg-transparent px-1.5 text-center text-inherit outline-none disabled:cursor-not-allowed disabled:opacity-60"
      >
        {(Object.keys(API_MODE_HINTS) as SendMode[]).map((mode) => (
          <option key={mode} value={mode} title={API_MODE_HINTS[mode]}>
            {mode}
          </option>
        ))}
      </select>
    </label>
  );
}

function HeaderProjectionModeButton() {
  const { chatProjectionMode, chatHydrationStatus, sessionId, actions } =
    useWorkspace();
  const showingCurrentHead = chatProjectionMode === "current_surface";
  const nextMode = showingCurrentHead ? "activity_surface" : "current_surface";

  return (
    <button
      type="button"
      title={
        showingCurrentHead
          ? "Showing current head projection. Click to show activity projection."
          : "Show current head projection"
      }
      aria-pressed={showingCurrentHead}
      disabled={!sessionId || chatHydrationStatus === "pact"}
      onClick={() => actions.setChatProjectionMode(nextMode)}
      className={cn(
        "lens-header-button flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40",
        showingCurrentHead && "bg-accent text-foreground",
      )}
    >
      <ListEnd className="size-3.5" />
    </button>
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

function HeaderBuiltInScaffoldsPill({ hidden = false }: { hidden?: boolean }) {
  const { dockOpen, toggleDock, sideOpen } = useLayoutMax();

  if (hidden) return null;

  return (
    <div className="lens-header-pill-group lens-header-builtins-group pointer-events-auto mr-3 flex shrink-0 items-center gap-1">
      {!sideOpen && (
        <>
          <HeaderNotesPopover />
        </>
      )}

      <button
        type="button"
        title={dockOpen ? "Hide Shell" : "Open Shell"}
        aria-label={dockOpen ? "Hide Shell" : "Open Shell"}
        aria-pressed={dockOpen}
        onClick={toggleDock}
        className={`lens-header-button flex size-6 items-center justify-center rounded hover:bg-accent hover:text-foreground ${
          dockOpen ? "bg-secondary text-foreground" : "text-muted-foreground"
        }`}
      >
        <SquareTerminal className="size-3.5" />
      </button>

      <HeaderTasksPopover />
    </div>
  );
}

function HeaderNotesPopover() {
  const [open, setOpen] = useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          title="Open notes"
          aria-label="Open notes"
          className="lens-header-button flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-secondary data-[state=open]:text-foreground"
        >
          <FileText className="size-3.5" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        side="bottom"
        sideOffset={8}
        className="w-80 border-0 bg-transparent p-0 shadow-none"
      >
        <HeaderNotesPreview />
      </PopoverContent>
    </Popover>
  );
}

function HeaderTasksPopover() {
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [progressCollapsed, setProgressCollapsed] = useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          title="Open tasks"
          aria-label="Open tasks"
          onClick={(event) => {
            if (open && pinned) {
              event.preventDefault();
              setPinned(false);
              setOpen(false);
            }
          }}
          className="lens-header-button flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-secondary data-[state=open]:text-foreground"
        >
          <ListTodo className="size-3.5" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        side="bottom"
        sideOffset={8}
        onEscapeKeyDown={(event) => {
          if (pinned) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (pinned) event.preventDefault();
        }}
        className="flex max-h-[calc(100vh-4rem)] w-80 flex-col gap-3 overflow-hidden border-0 bg-transparent p-0 shadow-none"
      >
        <TaskListCard
          className="mx-0 max-w-none"
          pinned={pinned}
          collapsed={progressCollapsed}
          onPinnedChange={setPinned}
          onCollapsedChange={setProgressCollapsed}
        />
        <HeaderNotesPreview />
      </PopoverContent>
    </Popover>
  );
}

function HeaderNotesPreview() {
  const scaffolds = useWorkspaceScaffoldPort();
  const data = scaffolds.getScaffold("internal_notes");
  const state = data?.state as InternalNotesState | undefined;
  const notes = state?.notes ?? [];
  const { sideOpen, toggleSide } = useLayoutMax();
  const [pinned, setPinned] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [openNoteId, setOpenNoteId] = useState<string | null>(null);

  const openFullNote = (note: NoteBlock, index: number) => {
    const noteId = noteKey(note, index);
    if (!sideOpen) toggleSide();
    const activate = () => {
      requestPaneActivation("internal_notes", { reveal: true });
    };
    const openNote = () => {
      window.dispatchEvent(
        new CustomEvent("lens:open-note", {
          detail: { noteId },
        }),
      );
    };
    activate();
    window.requestAnimationFrame(() => {
      activate();
      window.requestAnimationFrame(openNote);
    });
  };

  return (
    <section className="mx-0 flex min-h-0 w-full max-w-none flex-col rounded-2xl border border-border bg-card/95 px-4 py-3 text-sm shadow-xl shadow-black/20">
      <div className="mb-2 flex items-center gap-2">
        <FileText className="size-3.5 text-muted-foreground" />
        <h2 className="text-sm font-medium text-muted-foreground">Notes</h2>
        <div className="flex-1" />
        <button
          type="button"
          onClick={() => setPinned((value) => !value)}
          aria-pressed={pinned}
          className={cn(
            "flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground",
            pinned && "bg-secondary text-foreground",
          )}
          title={pinned ? "Unpin notes" : "Pin notes"}
          aria-label={pinned ? "Unpin notes" : "Pin notes"}
        >
          <Pin className="size-3.5 fill-current" />
        </button>
        <button
          type="button"
          onClick={() => setCollapsed((value) => !value)}
          className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          title={collapsed ? "Expand notes" : "Collapse notes"}
          aria-label={collapsed ? "Expand notes" : "Collapse notes"}
        >
          <ChevronDown
            className={cn(
              "size-3.5 transition-transform",
              collapsed && "-rotate-90",
            )}
          />
        </button>
      </div>

      {!collapsed && (
        <div className="flex max-h-[min(22rem,calc(100vh-23rem))] min-h-0 flex-col gap-1 overflow-y-auto pr-1">
          {notes.length === 0 ? (
            <div className="px-0.5 py-2 text-xs text-muted-foreground">
              No internal notes yet.
            </div>
          ) : (
            notes.map((note, index) => {
              const key = noteKey(note, index);
              const open = openNoteId === key;
              const content = note.content ?? "";
              return (
                <div key={key}>
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => setOpenNoteId(open ? null : key)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        setOpenNoteId(open ? null : key);
                      }
                    }}
                    className={cn(
                      "flex min-h-8 cursor-pointer items-center gap-2 rounded-md px-0.5 text-sm text-foreground hover:bg-accent",
                      open && "bg-accent/60",
                    )}
                  >
                    <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate">
                      {firstWords(content) || "Empty note"}
                    </span>
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        openFullNote(note, index);
                      }}
                      title="Open note"
                      aria-label="Open note"
                      className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-background hover:text-foreground"
                    >
                      <Maximize2 className="size-3.5" />
                    </button>
                  </div>
                  {open && (
                    <div className="ml-5 max-h-40 overflow-y-auto border-l border-border px-3 py-1.5 text-xs leading-relaxed text-muted-foreground">
                      {previewBlock(content)}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}
    </section>
  );
}

function noteKey(note: NoteBlock, index: number): string {
  return note.id ?? `note-${index}`;
}

function firstWords(content: string): string {
  return stripMarkdown(content).split(/\s+/).slice(0, 7).join(" ");
}

function previewBlock(content: string): string {
  const text = stripMarkdown(content);
  if (text.length <= 220) return text;
  return `${text.slice(0, 220).trim()}...`;
}

function stripMarkdown(content: string): string {
  return content
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^[-*+]\s+/gm, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function headerNavEntriesEqual(left: HeaderNavEntry, right: HeaderNavEntry): boolean {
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

function HeaderIcon({
  children,
  title,
  disabled,
  onClick,
  active,
}: {
  children: ReactNode;
  title: string;
  disabled?: boolean;
  onClick?: () => void;
  active?: boolean;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      disabled={disabled}
      onClick={onClick}
      className={`lens-header-button flex size-6 items-center justify-center rounded hover:bg-accent hover:text-foreground disabled:opacity-40 ${
        active ? "bg-secondary text-foreground" : "text-muted-foreground"
      }`}
    >
      {children}
    </button>
  );
}
