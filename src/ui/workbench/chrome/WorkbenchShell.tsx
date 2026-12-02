import { PluginNavBridge } from "@/plugin/registerManifestPlugins";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AppHeader } from "./AppHeader";
import { useCommandPaletteHotkey } from "./useCommandPaletteHotkey";
import { useRailShellHotkey } from "./useRailShellHotkey";
import { useSurfaceFrameHotkeys } from "@/ui/workbench/frame/useSurfaceFrameHotkeys";
import {
  getActiveViewSlotLocks,
  LayoutMaxProvider,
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
import {
  activeWorkbenchViewIdFromSnapshot,
  requestWorkbenchViewDeactivation,
  usePaneActivationEvents,
  useWorkbenchViewActivationEvents,
} from "@/ui/workbench/routing";
import { FloatingChatOverlay } from "@/ui/features/chat/FloatingChatOverlay";
import { FloatingChatWindow } from "@/ui/features/chat/FloatingChatWindow";
import { LastChatCornerButton } from "@/ui/features/chat/LastChatCornerButton";
import {
  captureLastChatTarget,
  fallbackLastChatTarget,
  isChatSurface,
  sameLastChatTarget,
  type FloatingChatSurfaceTarget,
  type LastChatTarget,
} from "@/ui/features/chat/lastChatTarget";
import { OverlayHost } from "@/ui/workbench/overlays/OverlayHost";
import { useAgentLaneWakeAutoOpen } from "@/ui/features/chat/useAgentLaneWakeAutoOpen";
import {
  useFleetChatWindowRequests,
  type FleetChatSessionTarget,
} from "@/ui/features/chat/fleetChatEvents";
import { useActiveChatSessionId } from "@/stores/session/sessions";
import { useWindowPort } from "@/stores/workbench/windows";
import {
  cardinalOccupant,
  defaultPaneIdForContribution,
  findCrossRegionMatch,
  findSurfaceRegion,
  hasWorkbenchPane,
  listWorkbenchPanes,
  regionHasExclusiveOccupant,
  resolvePaneContribution,
  type SurfaceInstance,
  type SurfaceOpenInput,
} from "@/ui/workbench/protocol";
import type { LayoutPort } from "@/ports";
import { buildExtensionSurfaceOpenInputs } from "@/stores/extensions/extensionStore";
import { resolveEphemeralSurface } from "@/ui/workbench/surfaces/SurfaceResolver";
import { surfaceToPane } from "@/ui/workbench/surfaces/surfacePaneBridge";
import { ReferenceOverlayRoot } from "@/ui/features/references/chips/referenceOverlay";

const CHAT_PANE_ID = defaultPaneIdForContribution("chat");

export function WorkbenchShell({ toasts }: { toasts?: ReactNode }) {
  const { activeProfileName, sessionCycle, sessionTitle } = useAppChromePort();

  return (
    <WorkbenchShellContent
      activeProfileName={activeProfileName}
      episode={sessionCycle}
      sessionTitle={sessionTitle}
      toasts={toasts}
    />
  );
}

function WorkbenchShellContent({
  activeProfileName,
  episode,
  sessionTitle,
  toasts,
}: {
  activeProfileName: string | null;
  episode: number | null;
  sessionTitle: string | null;
  toasts?: ReactNode;
}) {
  const windows = useWindowPort();
  // Read the port through a ref so this guard only re-runs when the active pane id ACTUALLY
  // changes — not on every window commit. useWindowPort() returns a fresh object each commit, and
  // this effect calls focusPane (itself a commit); depending on `[windows]` re-ran the effect after
  // its own focusPane, and when CHAT_PANE_ID couldn't satisfy the check (a bad layout — e.g. after a
  // session fails to restore) it looped forever → "Maximum update depth" → black screen. Depending
  // on the primitive activePaneId settles: once it's CHAT_PANE_ID the dep stops changing.
  const windowsRef = useRef(windows);
  windowsRef.current = windows;

  // A stable signature of the current pane set (sorted ids). It changes only
  // when panes are actually added/removed — e.g. a layout restore that drops the
  // active pane while keeping a stale activePaneId — NOT on every window commit
  // (useWindowPort returns a fresh object each commit) and NOT from focusPane
  // (which only moves the active id, never the pane set). Including it in the
  // deps lets the repair below fire on pane-set mutations the activePaneId dep
  // alone would miss, without reintroducing the focusPane self-loop that
  // depending on `[windows]` caused.
  const paneSetKey = listWorkbenchPanes(windows)
    .map((pane) => pane.id)
    .sort()
    .join("|");

  useEffect(() => {
    const w = windowsRef.current;
    const activePaneIsMissing =
      w.activePaneId != null &&
      !hasWorkbenchPane(w, (pane) => pane.id === w.activePaneId);
    if (activePaneIsMissing) w.focusPane(CHAT_PANE_ID);
  }, [windows.activePaneId, paneSetKey]);

  useEffect(() => registerTransientScrollbarState(), []);

  return (
    <LayoutStoreProvider>
      <LayoutMaxProvider>
        <SettingsProvider>
          <NavigationProvider>
            <PluginNavBridge />
            {import.meta.env.DEV ? <WireDevHook /> : null}
            <WorkbenchShellFrame
              activeProfileName={activeProfileName}
              episode={episode}
              sessionTitle={sessionTitle}
            />
            {toasts}
          </NavigationProvider>
        </SettingsProvider>
      </LayoutMaxProvider>
    </LayoutStoreProvider>
  );
}

type ActiveFloatingChat =
  | { scope: "fleet"; target: FleetChatSessionTarget }
  | { scope: "global"; target: LastChatTarget };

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
 * Dock a native session chat target into the right rail, reusing and moving
 * any already-open or floating surface for that session rather than leaving
 * it in main/floating or creating a duplicate pane.
 */
export function dockFloatingChatRightForLayout(
  layout: LayoutPort,
  target: FleetChatSessionTarget,
): boolean {
  return dockSurfaceInputToRegionForLayout(
    layout,
    {
      kind: "chat",
      placement: "tab",
      regionAffinity: "right",
      sessionId: target.id,
      chatBinding: {
        resolverId: "egregore.session",
        target: { sessionId: target.id },
        bindingRef: {
          subject: {
            kind: "egregore.session",
            id: target.id,
            label: target.title || target.id,
          },
          title: target.title || "Chat",
        },
        metadata: {
          source: "floating-chat",
        },
      },
      title: target.title || "Chat",
    },
    "right",
  );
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

function WorkbenchShellFrame({
  activeProfileName,
  episode,
  sessionTitle,
}: {
  activeProfileName: string | null;
  episode: number | null;
  sessionTitle: string | null;
}) {
  const layout = useLayoutPort();
  const slotLocks = useWorkbenchViewSlotLocks();
  const railShell = useRailShell();
  const leftRailLocked = isLeftRailToggleLocked(slotLocks, layout.state);
  const navigation = useNavigation();
  const activeChatSessionId = useActiveChatSessionId();
  const [floatingChat, setFloatingChat] = useState<ActiveFloatingChat | null>(null);
  const [lastChat, setLastChat] = useState<LastChatTarget | null>(null);
  const activeSurface = layout.state.surfaces[layout.state.activeSurfaceId];
  const activeContribution = activeSurface
    ? resolvePaneContribution(surfaceToPane(activeSurface, true))
    : null;
  const titlebarContract = useMemo(
    () =>
      buildTitlebarContract({
        activeContribution,
        activeProfileName,
        activeSurface: activeSurface ?? null,
        cwd: null,
        leftOpen: leftRailLocked
          ? layout.state.regions.left.mode === "open"
          : layout.state.regions.left.mode === "open" &&
            railShell.mode === "expanded",
        leftLocked: leftRailLocked,
        rightOpen: layout.state.regions.right.mode === "open",
        session: {
          cycle: episode,
          title: sessionTitle,
        },
      }),
    [activeContribution, activeProfileName, activeSurface, episode, layout.state, leftRailLocked, railShell.mode, sessionTitle],
  );
  const chatIsActive = !activeSurface || activeSurface.kind === "chat";
  const activeProjectId = activeSurfaceProjectId(activeSurface ?? null);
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
      fallbackLastChatTarget({
        activeChatSessionId: activeChatSessionId ?? null,
        activeSessionTitle: sessionTitle,
        activeProfileName,
      }),
    [activeProfileName, capturedChat, activeChatSessionId, lastChat, sessionTitle],
  );

  useEffect(() => {
    if (!capturedChat) return;
    setLastChat((current) =>
      sameLastChatTarget(current, capturedChat) ? current : capturedChat,
    );
  }, [capturedChat]);

  const handleFleetChatRequest = useCallback((target: FleetChatSessionTarget) => {
    setFloatingChat({ scope: "fleet", target });
  }, []);

  // Bring the workbench-view contract to life: activation/deactivation
  // events (settings and future full-workspace views) are handled here,
  // inside both the layout and window providers.
  useCommandPaletteHotkey();
  useRailShellHotkey();
  // The surface frame's shortcuts, from the frame's one action list.
  useSurfaceFrameHotkeys(layout);
  useWorkbenchViewActivationEvents();
  usePaneActivationEvents();
  useFleetChatWindowRequests(handleFleetChatRequest);
  // A non-main agent waking on the active session opens its lane surface.
  useAgentLaneWakeAutoOpen();

  useEffect(() => {
    if (floatingChat?.scope !== "fleet" || !floatingChat.target.projectId) return;
    if (activeProjectId === floatingChat.target.projectId) return;
    setFloatingChat(null);
  }, [activeProjectId, floatingChat]);

  const openLastChatFloating = useCallback(() => {
    if (!resolvedLastChat) return;
    setFloatingChat({ scope: "global", target: resolvedLastChat });
  }, [resolvedLastChat]);

  const closeFloatingChat = useCallback(() => {
    setFloatingChat(null);
  }, []);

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
    // Defer opening until after the restored post-takeover layout and
    // layoutMax effects settle so they do not re-close the right region.
    window.requestAnimationFrame(() => action());
  }, []);

  const promoteFloatingChat = useCallback(
    (target: FleetChatSessionTarget) => {
      setFloatingChat(null);
      runAfterTakeoverExit(() => {
        navigationRef.current.to({ kind: "session", sessionId: target.id });
      });
    },
    [runAfterTakeoverExit],
  );

  const dockFloatingChatRight = useCallback(
    (target: FleetChatSessionTarget) => {
      runAfterTakeoverExit(() => {
        if (dockFloatingChatRightForLayout(layoutRef.current, target)) {
          setFloatingChat(null);
        }
      });
    },
    [runAfterTakeoverExit],
  );

  const openFloatingSurfaceInRegion = useCallback(
    (target: FloatingChatSurfaceTarget, regionAffinity: "main" | "right") => {
      const s = target.surface;
      runAfterTakeoverExit(() => {
        if (regionAffinity === "main" && s.extensionId && s.extensionSurfaceId) {
          const navParams: Record<string, string | number | boolean> = {};
          for (const [key, value] of Object.entries(s.params ?? {})) {
            if (
              typeof value === "string" ||
              typeof value === "number" ||
              typeof value === "boolean"
            ) {
              navParams[key] = value;
            }
          }
          setFloatingChat(null);
          navigationRef.current.to({
            kind: "extension-surface",
            extensionId: s.extensionId,
            extensionSurfaceId: s.extensionSurfaceId,
            params: navParams,
            title: target.title,
            ...(s.chatBinding ? { chatBinding: s.chatBinding } : {}),
            ...(s.paneContextBinding
              ? { paneContextBinding: s.paneContextBinding }
              : {}),
          });
          return;
        }
        if (dockFloatingSurfaceRightForLayout(layoutRef.current, target, regionAffinity)) {
          setFloatingChat(null);
        }
      });
    },
    [runAfterTakeoverExit],
  );

  const dockFloatingSurfaceRight = useCallback(
    (target: FloatingChatSurfaceTarget) =>
      openFloatingSurfaceInRegion(target, "right"),
    [openFloatingSurfaceInRegion],
  );

  const promoteFloatingSurface = useCallback(
    (target: FloatingChatSurfaceTarget) =>
      openFloatingSurfaceInRegion(target, "main"),
    [openFloatingSurfaceInRegion],
  );

  const renderFloatingSurface = useCallback(
    (surface: SurfaceInstance) => resolveEphemeralSurface(surface, { active: false }),
    [],
  );

  const floatingSessionTarget: FleetChatSessionTarget | null = useMemo(() => {
    if (!floatingChat) return null;
    if (floatingChat.scope === "fleet") return floatingChat.target;
    if (floatingChat.target.kind === "egregore") {
      return {
        id: floatingChat.target.id,
        title: floatingChat.target.title,
        profileName: floatingChat.target.profileName ?? null,
        projectId: null,
        kind: "last-chat",
      };
    }
    return null;
  }, [floatingChat]);

  const floatingSurfaceTarget: FloatingChatSurfaceTarget | null =
    floatingChat?.scope === "global" && floatingChat.target.kind === "surface"
      ? floatingChat.target.surfaceTarget
      : null;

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
      ? layout.state.surfaces[layout.state.regions.right.activeSurfaceId] ?? null
      : null;
  const mainActiveSurface = layout.state.regions.main.activeSurfaceId
    ? layout.state.surfaces[layout.state.regions.main.activeSurfaceId] ?? null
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
  // Hide the corner trigger when the docked right region already shows a chat
  // (preventing overlap with its Send button) or main already displays the
  // same chat (outside a full-workspace takeover like Settings).
  const cornerHidden =
    floatingChat !== null ||
    (!activeTakeover &&
      (isChatSurface(rightActiveSurface) ||
        sameLastChatTarget(mainChatTarget, resolvedLastChat)));

  return (
    <div className="lens-app-shell">
      <TitleBar contract={titlebarContract} />
      <div className="u-relative u-stack u-min-h-0 u-flex-1">
        <TiledWorkbench />
        {/* AppHeader is an absolute-positioned, transparent overlay inside
            this positioned container. Mounted after the workbench so it
            stacks on top via DOM order even at the same z-index. */}
        <AppHeader />
        {chatIsActive && <FloatingChatOverlay />}
        {resolvedLastChat ? (
          <LastChatCornerButton
            chatTitle={cornerTitle}
            hidden={cornerHidden}
            onOpen={openLastChatFloating}
          />
        ) : null}
        {floatingSurfaceTarget ? (
          <FloatingChatWindow
            surfaceTarget={floatingSurfaceTarget}
            renderSurface={renderFloatingSurface}
            compact
            initialPlacement="corner"
            onClose={closeFloatingChat}
            onDockRight={dockFloatingSurfaceRight}
            onPromote={promoteFloatingSurface}
          />
        ) : floatingSessionTarget ? (
          <FloatingChatWindow
            target={floatingSessionTarget}
            compact={floatingChat?.scope === "global"}
            initialPlacement={
              floatingChat?.scope === "global" ? "corner" : "default"
            }
            onClose={closeFloatingChat}
            onDockRight={dockFloatingChatRight}
            onPromote={promoteFloatingChat}
          />
        ) : null}
      </div>
      <OverlayHost />
      {/* References (a ticket, decision or message clicked anywhere) open over the window. */}
      <ReferenceOverlayRoot />
      {import.meta.env.DEV && isDevInspectorEnabled() && <DevInspector />}
    </div>
  );
}

function registerTransientScrollbarState() {
  const timers = new WeakMap<Element, number>();
  const activeTimers = new Set<number>();

  const markScrolling = (event: Event) => {
    const target = scrollTargetElement(event.target);
    if (!target) return;
    target.setAttribute("data-lens-scrolling", "true");
    const previousTimer = timers.get(target);
    if (previousTimer != null) {
      window.clearTimeout(previousTimer);
      activeTimers.delete(previousTimer);
    }
    const timer = window.setTimeout(() => {
      target.removeAttribute("data-lens-scrolling");
      timers.delete(target);
      activeTimers.delete(timer);
    }, 900);
    timers.set(target, timer);
    activeTimers.add(timer);
  };

  document.addEventListener("scroll", markScrolling, true);
  return () => {
    document.removeEventListener("scroll", markScrolling, true);
    for (const timer of activeTimers) window.clearTimeout(timer);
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

function activeSurfaceProjectId(surface: SurfaceInstance | null): string | null {
  if (!surface) return null;
  const projectId = surface.params?.projectId;
  if (typeof projectId !== "string") return null;
  const trimmed = projectId.trim();
  return trimmed || null;
}
