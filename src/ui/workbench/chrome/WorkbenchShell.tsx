import { PluginNavBridge } from "@/plugin/registerManifestPlugins";
import { noteScrollActiveEnd, noteScrollActiveStart } from "@/lib/scrollActivity";
import { SettingsLinkBridge } from "@/ui/features/app-pages/settings/settingsNavigation";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AppHeader } from "./AppHeader";
import { useCommandPaletteHotkey } from "./useCommandPaletteHotkey";
import { useRailShellHotkey } from "./useRailShellHotkey";
import { useSurfaceFrameHotkeys } from "@/ui/workbench/frame/useSurfaceFrameHotkeys";
import {
  getActiveViewSlotLocks,
  LayoutStoreProvider,
  isLeftRailToggleLocked,
  useLayoutPort,
  useWorkbenchViewSlotLocks,
} from "@/stores/workbench/layout";
import { useRailShell } from "@/stores/workbench/railShell";
import { buildTitlebarContract } from "@/ui/workbench/contracts";
import { TitleBar } from "./TitleBar";
import { useAppChromePort } from "@/stores/workbench/appChrome";
import { DevInspector } from "@/ui/dev/DevInspector";
import { SettingsProvider } from "@/stores/workbench/appChrome";
import {
  NavigationProvider,
  useNavigation,
} from "@/stores/workbench/navigation/NavigationProvider";
import { WireDevHook } from "@/testing/wire/WireDevHook";
import { TiledWorkbench } from "@/ui/workbench";
import { WholeScreenSlotsProvider } from "@/ui/workbench/wholeScreen";
import {
  activeWorkbenchViewIdFromSnapshot,
  requestWorkbenchViewDeactivation,
  usePaneActivationEvents,
  useWorkbenchViewActivationEvents,
} from "@/ui/workbench/routing";
import { LastChatCornerButton } from "@/ui/features/chat/LastChatCornerButton";
import { MobileHeader } from "./MobileHeader";
import {
  captureLastChatTarget,
  fallbackLastChatTarget,
  isLastChatCornerHidden,
  sameLastChatTarget,
  type FloatingChatSurfaceTarget,
  type LastChatTarget,
} from "@/ui/features/chat/lastChatTarget";
import { OverlayHost } from "@/ui/workbench/overlays/OverlayHost";
import { useAgentLaneWakeAutoOpen } from "@/ui/features/chat/useAgentLaneWakeAutoOpen";
import { useActiveChatSessionId } from "@/stores/session/sessions";
import {
  cardinalOccupant,
  findCrossRegionMatch,
  findSurfaceRegion,
  regionHasExclusiveOccupant,
  resolvePaneContribution,
  type SurfaceOpenInput,
} from "@/ui/workbench/protocol";
import type { LayoutPort } from "@/ports";
import { buildExtensionSurfaceOpenInputs } from "@/stores/extensions/extensionStore";
import { surfaceToPane } from "@/ui/workbench/surfaces/surfacePaneBridge";
import { WorkbenchTileRowExtras } from "./WorkbenchTileRowExtras";
import { useChatTabOpeners } from "./chatTabOpeners";
import { useWorkbenchEngine } from "@/stores/workbench/engine";
import { MAIN_WINDOW_ID, isPopoutWindowId } from "@/stores/workbench/windows/osWindows";
import { useOsWindowHost } from "@/ui/workbench/windows/useOsWindowHost";
import { WindowRail, windowHasRail } from "@/ui/workbench/windows/WindowRail";
import { egregoreChatEnabled } from "@/lib/buildFeatures";
import { surfaceForDisplay, WORKSPACE_TITLE } from "@/ui/workbench/surfaces/surfaceForDisplay";

function NativeLaneWake() {
  useAgentLaneWakeAutoOpen();
  return null;
}

export function WorkbenchShell({
  toasts,
  windowId = MAIN_WINDOW_ID,
}: {
  toasts?: ReactNode;
  /** which OS window this is (the main window or a pop-out). */
  windowId?: string;
}) {
  const { activeProfileName, sessionCycle, sessionTitle } = useAppChromePort();

  return (
    <WorkbenchShellContent
      activeProfileName={activeProfileName}
      episode={sessionCycle}
      sessionTitle={sessionTitle}
      toasts={toasts}
      windowId={windowId}
    />
  );
}

function WorkbenchShellContent({
  activeProfileName,
  episode,
  sessionTitle,
  toasts,
  windowId,
}: {
  activeProfileName: string | null;
  episode: number | null;
  sessionTitle: string | null;
  toasts?: ReactNode;
  windowId: string;
}) {
  useEffect(() => registerTransientScrollbarState(), []);

  return (
    <LayoutStoreProvider windowId={windowId}>
      <WholeScreenSlotsProvider>
        <SettingsProvider>
          <NavigationProvider>
            <PluginNavBridge />
            <SettingsLinkBridge />
            {import.meta.env.DEV ? <WireDevHook /> : null}
            <WorkbenchShellFrame
              activeProfileName={activeProfileName}
              episode={episode}
              sessionTitle={sessionTitle}
              mobileNotices={document.documentElement.dataset.lensMobile ? toasts : null}
            />
            {!document.documentElement.dataset.lensMobile && toasts}
          </NavigationProvider>
        </SettingsProvider>
      </WholeScreenSlotsProvider>
    </LayoutStoreProvider>
  );
}

function sameSurfaceParams(
  left: Readonly<Record<string, unknown>> | undefined,
  right: Readonly<Record<string, unknown>> | undefined,
): boolean {
  const l = left ?? {};
  const r = right ?? {};
  const lKeys = Object.keys(l);
  const rKeys = Object.keys(r);
  return (
    lKeys.length === rKeys.length &&
    lKeys.every((key) => Object.prototype.hasOwnProperty.call(r, key) && Object.is(l[key], r[key]))
  );
}

function dockSurfaceInputToRegionForLayout(
  layout: LayoutPort,
  primaryInput: SurfaceOpenInput,
  targetRegion: "main" | "right",
  extraInputs: SurfaceOpenInput[] = [],
  existingSurfaceId?: string,
): boolean {
  const readState = () => (layout.getState ? layout.getState() : layout.state);
  const initialState = readState();
  if (
    targetRegion !== "main" &&
    getActiveViewSlotLocks()[targetRegion]?.mode === "locked-closed"
  ) {
    return false;
  }

  let match =
    findCrossRegionMatch(initialState, primaryInput) ??
    (existingSurfaceId
      ? findCrossRegionMatch(initialState, {
          ...primaryInput,
          surfaceId: existingSurfaceId,
        })
      : null);

  if (!match && primaryInput.kind === "extension" && !primaryInput.chatBinding) {
    for (const surface of Object.values(initialState.surfaces)) {
      if (
        surface.kind === "extension" &&
        !surface.chatBinding &&
        surface.extensionId === primaryInput.extensionId &&
        surface.extensionSurfaceId === primaryInput.extensionSurfaceId &&
        sameSurfaceParams(surface.params, primaryInput.params)
      ) {
        const overlay = initialState.floating.find(
          (candidate) => candidate.ref.surfaceId === surface.id,
        );
        const regionId = overlay
          ? surface.regionAffinity
          : findSurfaceRegion(initialState, surface.id);
        if (overlay || regionId) {
          match = { regionId: regionId ?? surface.regionAffinity, surface };
          break;
        }
      }
    }
  }

  if (match) {
    if (regionHasExclusiveOccupant(initialState, targetRegion, match.surface.id)) {
      return false;
    }
    const floatingOverlay = initialState.floating.find(
      (overlay) => overlay.ref.surfaceId === match.surface.id,
    );
    if (floatingOverlay) {
      if (
        match.surface.regionAffinity !== targetRegion &&
        cardinalOccupant(initialState, targetRegion, match.surface, match.surface.id)
      ) {
        return false;
      }
      if (
        initialState.maximized &&
        initialState.maximized.surfaceId !== match.surface.id
      ) {
        layout.restoreMaximizedSurface();
      }
      layout.dockFloatingSurface(floatingOverlay.id, targetRegion);
      return findSurfaceRegion(readState(), match.surface.id) === targetRegion;
    }
    if (match.regionId !== targetRegion) {
      const hasAnchoredChatIdentity =
        Boolean(match.surface.chatBinding) ||
        (match.surface.kind === "chat" &&
          typeof match.surface.sessionId === "string" &&
          match.surface.sessionId.trim().length > 0);
      const lockedRefusal =
        match.surface.closePolicy === "locked" &&
        !(
          targetRegion !== "main" &&
          hasAnchoredChatIdentity &&
          match.surface.regionClaim !== "exclusive"
        );
      if (
        lockedRefusal ||
        match.surface.regionClaim === "exclusive" ||
        cardinalOccupant(initialState, targetRegion, match.surface, match.surface.id)
      ) {
        return false;
      }
      if (
        initialState.maximized &&
        initialState.maximized.surfaceId !== match.surface.id
      ) {
        layout.restoreMaximizedSurface();
      }
      layout.moveSurface(match.surface.id, targetRegion);
      return findSurfaceRegion(readState(), match.surface.id) === targetRegion;
    }
    if (
      initialState.maximized &&
      initialState.maximized.surfaceId !== match.surface.id
    ) {
      layout.restoreMaximizedSurface();
    }
    const focusedId = layout.openSurface(primaryInput);
    return findSurfaceRegion(readState(), focusedId || match.surface.id) === targetRegion;
  }

  if (
    regionHasExclusiveOccupant(initialState, targetRegion) ||
    cardinalOccupant(initialState, targetRegion, primaryInput)
  ) {
    return false;
  }
  if (initialState.maximized) {
    layout.restoreMaximizedSurface();
  }
  const openedId = layout.openSurface(primaryInput);
  if (!openedId || findSurfaceRegion(readState(), openedId) !== targetRegion) {
    return false;
  }
  for (const input of extraInputs) {
    layout.openSurface(input);
  }
  if (extraInputs.length > 0) layout.focusSurface(openedId);
  return true;
}

/**
 * Dock a captured floating-chat surface target into the requested workbench
 * region, moving or docking any already-open matching surface instead of
 * focusing it in place in another region.
 */
export function dockFloatingSurfaceRightForLayout(
  layout: LayoutPort,
  target: FloatingChatSurfaceTarget,
  regionAffinity: "main" | "right" = "right",
): boolean {
  const s = target.surface;
  const readState = () => (layout.getState ? layout.getState() : layout.state);
  const existingSurfaceId =
    s.id &&
    !s.id.startsWith("floating-last-chat:") &&
    readState().surfaces[s.id] !== undefined
      ? s.id
      : undefined;
  if (s.extensionId && s.extensionSurfaceId) {
    const inputs = buildExtensionSurfaceOpenInputs({
      extensionId: s.extensionId,
      surfaceId: s.extensionSurfaceId,
      params: s.params ?? {},
      ...(s.chatBinding ? { chatBinding: s.chatBinding } : {}),
      ...(s.paneContextBinding
        ? { paneContextBinding: s.paneContextBinding }
        : {}),
      title: target.title,
      placement: "tab",
      regionAffinity,
    });
    if (inputs.length > 0) {
      return dockSurfaceInputToRegionForLayout(
        layout,
        inputs[0]!,
        regionAffinity,
        inputs.slice(1),
        existingSurfaceId,
      );
    }
  }
  return dockSurfaceInputToRegionForLayout(
    layout,
    {
      kind: "extension",
      extensionId: s.extensionId,
      extensionSurfaceId: s.extensionSurfaceId,
      ...(s.params ? { params: s.params } : {}),
      ...(s.chatBinding ? { chatBinding: s.chatBinding } : {}),
      ...(s.paneContextBinding
        ? { paneContextBinding: s.paneContextBinding }
        : {}),
      ...(s.contextScopeBinding
        ? { contextScopeBinding: s.contextScopeBinding }
        : {}),
      title: target.title,
      placement: "tab",
      regionAffinity,
    },
    regionAffinity,
    [],
    existingSurfaceId,
  );
}

function openCapturedSurfaceInMain(
  layout: LayoutPort,
  target: FloatingChatSurfaceTarget,
): void {
  dockFloatingSurfaceRightForLayout(layout, target, "main");
}

function WorkbenchShellFrame({
  activeProfileName,
  episode,
  sessionTitle,
  mobileNotices,
}: {
  mobileNotices?: ReactNode;
  activeProfileName: string | null;
  episode: number | null;
  sessionTitle: string | null;
}) {
  const layout = useLayoutPort();
  const engine = useWorkbenchEngine();
  const popout = isPopoutWindowId(layout.windowId);
  // this window's part in the window model (tabs in and out, focus from another
  // window, the window list; a pop-out's × and OS close return its tabs).
  useOsWindowHost(layout, {
    surfaceSnapshot: (surfaceId) => engine.stores.surfaceState.getState().records[surfaceId]?.snapshot,
  });
  const slotLocks = useWorkbenchViewSlotLocks();
  const railShell = useRailShell();
  const leftRailLocked = isLeftRailToggleLocked(slotLocks, layout.state);
  const navigation = useNavigation();
  const activeChatSessionId = useActiveChatSessionId();
  const [lastChat, setLastChat] = useState<LastChatTarget | null>(null);
  const activeSurface = surfaceForDisplay(layout.state.surfaces[layout.state.activeSurfaceId]);
  const activeContribution = activeSurface
    ? resolvePaneContribution(surfaceToPane(activeSurface, true))
    : null;
  const titlebarContract = useMemo(
    () =>
      buildTitlebarContract({
        activeContribution,
        activeProfileName: egregoreChatEnabled ? activeProfileName : null,
        activeSurface: activeSurface ?? null,
        cwd: null,
        leftOpen: leftRailLocked
          ? layout.state.regions.left.mode === "open"
          : layout.state.regions.left.mode === "open" &&
            railShell.mode === "expanded",
        // A pop-out has no main-window rail to toggle (its own slim rail, if any, stays).
        leftLocked: leftRailLocked || popout,
        rightOpen: layout.state.regions.right.mode === "open",
        session: {
          cycle: egregoreChatEnabled ? episode : null,
          title: egregoreChatEnabled ? sessionTitle : WORKSPACE_TITLE,
        },
      }),
    [activeContribution, activeProfileName, activeSurface, episode, layout.state, leftRailLocked, popout, railShell.mode, sessionTitle],
  );
  const capturedChat = useMemo(
    () =>
      captureLastChatTarget({
        activeSurface: activeSurface ?? null,
        activeContribution: activeContribution ?? null,
        activeChatSessionId: activeChatSessionId ?? null,
        activeSessionTitle: sessionTitle,
        activeProfileName,
      }),
    [activeContribution, activeProfileName, activeSurface, activeChatSessionId, sessionTitle],
  );
  const resolvedLastChat = useMemo(
    () =>
      lastChat ??
      capturedChat ??
      (egregoreChatEnabled ? fallbackLastChatTarget({
        activeChatSessionId: activeChatSessionId ?? null,
        activeSessionTitle: sessionTitle,
        activeProfileName,
      }) : null),
    [activeProfileName, capturedChat, activeChatSessionId, lastChat, sessionTitle],
  );

  useEffect(() => {
    if (!capturedChat) return;
    setLastChat((current) =>
      sameLastChatTarget(current, capturedChat) ? current : capturedChat,
    );
  }, [capturedChat]);

  // Bring the workbench-view contract to life: activation/deactivation
  // events (settings and future full-workspace views) are handled here,
  // inside both the layout and window providers.
  useCommandPaletteHotkey();
  // The surface frame's shortcuts, from the frame's one action list.
  useSurfaceFrameHotkeys(layout);
  useWorkbenchViewActivationEvents();
  usePaneActivationEvents();

  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const navigationRef = useRef(navigation);
  navigationRef.current = navigation;

  const runAfterTakeoverExit = useCallback((action: () => void) => {
    const activeTakeover = activeWorkbenchViewIdFromSnapshot();
    if (!activeTakeover) {
      action();
      return;
    }
    requestWorkbenchViewDeactivation(activeTakeover);
    // Defer opening until after the restored post-takeover layout settles so it
    // does not re-close the right region.
    window.requestAnimationFrame(() => action());
  }, []);

  // a chat is a tab, never a separate floating window. A Fleet chat
  // request and the last-chat corner open the chat as a tab in the work area
  // (or focus and flash its tab when it is already open).
  const { openChatTab, openSurfaceChatTab } = useChatTabOpeners({
    navigationRef,
    layoutRef,
    runAfterTakeoverExit,
    openSurfaceInMain: openCapturedSurfaceInMain,
  });

  const openLastChatTab = useCallback(() => {
    if (!resolvedLastChat) return;
    if (resolvedLastChat.kind === "surface") {
      openSurfaceChatTab(resolvedLastChat.surfaceTarget);
      return;
    }
    openChatTab({
      id: resolvedLastChat.id,
      title: resolvedLastChat.title,
      profileName: resolvedLastChat.profileName ?? null,
      projectId: null,
      kind: "last-chat",
    });
  }, [openChatTab, openSurfaceChatTab, resolvedLastChat]);

  useEffect(() => {
    if (popout || typeof window === "undefined") return;
    const electron = (window as unknown as {
      lensElectron?: { on?: (event: string, fn: (payload: unknown) => void) => () => void };
    }).lensElectron;
    return electron?.on?.("lens.open_target", (payload) => {
      if (!payload || typeof payload !== "object") return;
      const target = (payload as { target?: unknown }).target;
      if (target === "logs") {
        runAfterTakeoverExit(() => {
          layoutRef.current.openSurface({
            kind: "logs",
            title: "Logs",
            regionAffinity: "right",
            placement: "tab",
          });
        });
      }
    });
  }, [popout, runAfterTakeoverExit]);

  const cornerTitle =
    resolvedLastChat?.kind === "surface"
      ? resolvedLastChat.surfaceTarget.title
      : resolvedLastChat?.title ?? "";

  const activeTakeover =
    Boolean(activeWorkbenchViewIdFromSnapshot()) ||
    activeSurface?.kind === "settings";
  const rightActiveSurface =
    layout.state.regions.right.mode === "open" &&
    layout.state.regions.right.activeSurfaceId
      ? surfaceForDisplay(layout.state.surfaces[layout.state.regions.right.activeSurfaceId]) ?? null
      : null;
  const mainActiveSurface = layout.state.regions.main.activeSurfaceId
    ? surfaceForDisplay(layout.state.surfaces[layout.state.regions.main.activeSurfaceId]) ?? null
    : null;
  const mainContribution = mainActiveSurface
    ? resolvePaneContribution(surfaceToPane(mainActiveSurface, true))
    : null;
  const mainChatTarget = useMemo(
    () =>
      captureLastChatTarget({
        activeSurface: mainActiveSurface,
        activeContribution: mainContribution ?? null,
        activeChatSessionId: activeChatSessionId ?? null,
        activeSessionTitle: sessionTitle,
        activeProfileName,
      }),
    [activeProfileName, activeChatSessionId, mainActiveSurface, mainContribution, sessionTitle],
  );
  const maximizedSurface = layout.state.maximized
    ? surfaceForDisplay(layout.state.surfaces[layout.state.maximized.surfaceId]) ?? null
    : null;
  // Hide the corner trigger when a chat surface is maximized (or when the
  // docked right region already shows a chat / main already displays the same
  // chat outside a takeover). When a non-chat surface is maximized, keep the
  // corner trigger available unless a floating chat card is already open.
  const cornerHidden = isLastChatCornerHidden({
    floatingChatOpen: false,
    maximizedSurface,
    activeTakeover,
    rightActiveSurface,
    mainChatTarget,
    resolvedLastChat,
  });

  const work = (
    <div className="u-relative u-stack u-min-h-0 u-flex-1 lens-window-work">
      <WorkbenchTileRowExtras>
        <TiledWorkbench />
      </WorkbenchTileRowExtras>
      {/* AppHeader is an absolute-positioned, transparent overlay inside
          this positioned container. Mounted after the workbench so it
          stacks on top via DOM order even at the same z-index. */}
      <AppHeader />
      {/* A chat of a plugin is reached through the ease of access button. */}
      {!popout && resolvedLastChat?.kind === "egregore" ? (
        <LastChatCornerButton
          chatTitle={cornerTitle}
          hidden={cornerHidden}
          onOpen={openLastChatTab}
        />
      ) : null}
    </div>
  );

  return (
    <div className="lens-app-shell" data-lens-window={popout ? "popout" : "main"}>
      {!popout ? <MainWindowOnly /> : null}
      <TitleBar contract={titlebarContract} />
      {document.documentElement.dataset.lensMobile && <MobileHeader />}
      {mobileNotices}
      {popout ? (
        // a pop-out: its own slim rail (window types that have one), then its work area.
        <div className="lens-window-body">
          {windowHasRail(layout.state) ? <WindowRail port={layout} /> : null}
          {work}
        </div>
      ) : (
        work
      )}
      <OverlayHost />
      {import.meta.env.DEV && isDevInspectorEnabled() && <DevInspector />}
    </div>
  );
}

/** What only the main window runs: the rail hotkey (the main rail) and a waking
 * agent's lane auto-open (one window opens it, not every pop-out). */
function MainWindowOnly() {
  useRailShellHotkey();
  return egregoreChatEnabled ? <NativeLaneWake /> : null;
}

function registerTransientScrollbarState() {
  const timers = new WeakMap<Element, number>();
  const activeTimers = new Set<number>();

  const markScrolling = (event: Event) => {
    const target = scrollTargetElement(event.target);
    if (!target) return;
    if (target.getAttribute("data-lens-scrolling") !== "true") {
      target.setAttribute("data-lens-scrolling", "true");
      noteScrollActiveStart();
    }
    const previousTimer = timers.get(target);
    if (previousTimer != null) {
      window.clearTimeout(previousTimer);
      activeTimers.delete(previousTimer);
    }
    const timer = window.setTimeout(() => {
      if (target.getAttribute("data-lens-scrolling") === "true") {
        target.removeAttribute("data-lens-scrolling");
        noteScrollActiveEnd();
      }
      timers.delete(target);
      activeTimers.delete(timer);
    }, 900);
    timers.set(target, timer);
    activeTimers.add(timer);
  };

  document.addEventListener("scroll", markScrolling, true);
  return () => {
    document.removeEventListener("scroll", markScrolling, true);
    for (const timer of activeTimers) {
      window.clearTimeout(timer);
      noteScrollActiveEnd();
    }
    activeTimers.clear();
  };
}

function scrollTargetElement(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target;
  if (target === document) return document.scrollingElement;
  return null;
}

function isDevInspectorEnabled(): boolean {
  if (typeof window === "undefined") return false;
  const params = new URLSearchParams(window.location.search);
  return (
    params.get("inspect") === "1" ||
    window.localStorage.getItem("lens:dev-inspector") === "1"
  );
}
