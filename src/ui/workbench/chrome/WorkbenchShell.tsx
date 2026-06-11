import { useEffect } from "react";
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
import { FloatingChatOverlay } from "@/ui/features/chat/FloatingChatOverlay";
import { useWindowPort } from "@/stores/workbench/windows";
import {
  defaultPaneIdForContribution,
  hasWorkbenchPane,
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
    <LayoutMaxProvider>
      <LayoutStoreProvider>
        <SettingsProvider>
          <WorkbenchShellFrame
            activeProfileName={activeProfileName}
            episode={episode}
            sessionTitle={sessionTitle}
          />
        </SettingsProvider>
      </LayoutStoreProvider>
    </LayoutMaxProvider>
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
  const activeSurface = layout.state.surfaces[layout.state.activeSurfaceId];
  const chatIsActive = !activeSurface || activeSurface.kind === "chat";

  return (
    <div className="lens-app-shell flex h-screen w-screen flex-col bg-background text-foreground">
      <TitleBar
        profileName={activeProfileName}
        sessionTitle={sessionTitle ?? "New conversation"}
        sessionCycle={episode}
        cwd={null}
      />
      <div className="relative flex min-h-0 flex-1 flex-col">
        <TiledWorkbench />
        {/* AppHeader is an absolute-positioned, transparent overlay inside this
            relative container. Mounted after the workbench so it stacks on top
            via DOM order even at the same z-index. */}
        <AppHeader />
        {chatIsActive && <FloatingChatOverlay />}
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
