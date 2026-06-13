import { useCallback, useEffect, useState } from "react";
import { AppHeader } from "./AppHeader";
import { CommandPalette } from "./CommandPalette";
import {
  LayoutMaxProvider,
  LayoutStoreProvider,
  useLayoutPort,
} from "@/stores/workbench/layout";
import { TitleBar } from "./TitleBar";
import { useAppChromePort } from "@/stores/workbench/appChrome";
import { DevInspector } from "@/ui/dev/DevInspector";
import { SettingsProvider } from "@/stores/workbench/appChrome";
import { TiledWorkbench } from "@/ui/workbench";
import {
  usePaneActivationEvents,
  useWorkbenchViewActivationEvents,
} from "@/ui/workbench/routing";
import { FloatingChatOverlay } from "@/ui/features/chat/FloatingChatOverlay";
import { FloatingChatWindow } from "@/ui/features/chat/FloatingChatWindow";
import { useAuxLaneWakeAutoOpen } from "@/ui/features/chat/useAuxLaneWakeAutoOpen";
import {
  useFleetChatWindowRequests,
  type FleetChatSessionTarget,
} from "@/ui/features/chat/fleetChatEvents";
import { useWindowPort } from "@/stores/workbench/windows";
import { useChatPort } from "@/stores/session/sessions";
import {
  defaultPaneIdForContribution,
  hasWorkbenchPane,
  type SurfaceInstance,
} from "@/ui/workbench/protocol";

const CHAT_PANE_ID = defaultPaneIdForContribution("chat");

export function WorkbenchShell() {
  const { activeProfileName, sessionCycle, sessionTitle } = useAppChromePort();

  return (
    <WorkbenchShellContent
      activeProfileName={activeProfileName}
      episode={sessionCycle}
      sessionTitle={sessionTitle}
    />
  );
}

function WorkbenchShellContent({
  activeProfileName,
  episode,
  sessionTitle,
}: {
  activeProfileName: string | null;
  episode: number | null;
  sessionTitle: string | null;
}) {
  const windows = useWindowPort();

  useEffect(() => {
    const activePaneIsMissing =
      windows.activePaneId != null &&
      !hasWorkbenchPane(windows, (pane) => pane.id === windows.activePaneId);
    if (activePaneIsMissing) windows.focusPane(CHAT_PANE_ID);
  }, [windows]);

  useEffect(() => registerTransientScrollbarState(), []);

  return (
    <LayoutStoreProvider>
      <LayoutMaxProvider>
        <SettingsProvider>
          <WorkbenchShellFrame
            activeProfileName={activeProfileName}
            episode={episode}
            sessionTitle={sessionTitle}
          />
        </SettingsProvider>
      </LayoutMaxProvider>
    </LayoutStoreProvider>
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
  const chat = useChatPort();
  const [floatingChatTarget, setFloatingChatTarget] =
    useState<FleetChatSessionTarget | null>(null);
  const activeSurface = layout.state.surfaces[layout.state.activeSurfaceId];
  const chatIsActive = !activeSurface || activeSurface.kind === "chat";
  const activeProjectId = activeSurfaceProjectId(activeSurface ?? null);
  // Bring the workbench-view contract to life: activation/deactivation
  // events (settings and future full-workspace views) are handled here,
  // inside both the layout and window providers.
  useWorkbenchViewActivationEvents();
  usePaneActivationEvents();
  useFleetChatWindowRequests(setFloatingChatTarget);
  // An auxiliary waking on the active session opens its lane surface.
  useAuxLaneWakeAutoOpen();

  useEffect(() => {
    if (!floatingChatTarget?.projectId) return;
    if (activeProjectId === floatingChatTarget.projectId) return;
    setFloatingChatTarget(null);
  }, [activeProjectId, floatingChatTarget?.projectId]);

  const promoteFloatingChat = useCallback(
    (target: FleetChatSessionTarget) => {
      layout.openSurface({
        kind: "chat",
        placement: "split",
        regionAffinity: "main",
        sessionId: target.id,
        title: target.title || "Chat",
      });
      void chat.selectSession(target.id);
      setFloatingChatTarget(null);
    },
    [chat, layout],
  );

  const dockFloatingChatRight = useCallback(
    (target: FleetChatSessionTarget) => {
      layout.openSurface({
        kind: "chat",
        placement: "tab",
        regionAffinity: "right",
        sessionId: target.id,
        title: target.title || "Chat",
      });
      void chat.selectSession(target.id);
      setFloatingChatTarget(null);
    },
    [chat, layout],
  );

  return (
    <div className="lens-app-shell">
      <TitleBar
        profileName={activeProfileName}
        sessionTitle={sessionTitle ?? "New conversation"}
        sessionCycle={episode}
        cwd={null}
      />
      <div className="u-relative u-stack u-min-h-0 u-flex-1">
        <TiledWorkbench />
        {/* AppHeader is an absolute-positioned, transparent overlay inside
            this positioned container. Mounted after the workbench so it
            stacks on top via DOM order even at the same z-index. */}
        <AppHeader />
        {chatIsActive && <FloatingChatOverlay />}
        {floatingChatTarget ? (
          <FloatingChatWindow
            target={floatingChatTarget}
            onClose={() => setFloatingChatTarget(null)}
            onDockRight={dockFloatingChatRight}
            onPromote={promoteFloatingChat}
          />
        ) : null}
        <CommandPalette />
      </div>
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
