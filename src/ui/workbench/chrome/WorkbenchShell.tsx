import { AppHeader } from "./AppHeader";
import { LayoutMaxProvider } from "@/stores/workbench/layout";
import { TitleBar } from "./TitleBar";
import { useAppChromePort } from "@/stores/workbench/appChrome";
import { DevInspector } from "@/ui/dev/DevInspector";
import {
  AppPageProvider,
  SettingsProvider,
  useAppPage,
} from "@/stores/workbench/appChrome";
import { WorkbenchRoot } from "@/ui/workbench";
import { FloatingChatOverlay } from "@/ui/features/chat/FloatingChatOverlay";
import { useWindowPort } from "@/stores/workbench/windows";
import { defaultPaneIdForContribution } from "@/ui/workbench/protocol";

const CHAT_PANE_ID = defaultPaneIdForContribution("chat");

export function WorkbenchShell() {
  const { activeProfileName, sessionCycle } = useAppChromePort();

  return (
    <SettingsProvider>
      <AppPageProvider>
        <WorkbenchShellContent
          activeProfileName={activeProfileName}
          episode={sessionCycle}
        />
      </AppPageProvider>
    </SettingsProvider>
  );
}

function WorkbenchShellContent({
  activeProfileName,
  episode,
}: {
  activeProfileName: string | null;
  episode: number | null;
}) {
  const { activePage } = useAppPage();
  const windows = useWindowPort();
  const activePane = [
    ...Object.values(windows.slots).flat(),
    ...windows.floatingPanes,
  ].find((pane) => pane.id === windows.activePaneId);
  const chatIsActive =
    !activePane ||
    activePane.id === CHAT_PANE_ID ||
    activePane.componentId === "chat";

  return (
    <LayoutMaxProvider>
      <div className="lens-app-shell flex h-screen w-screen flex-col bg-background text-foreground">
        <TitleBar
          profileName={activeProfileName}
          sessionTitle={episode != null ? `cycle ${episode}` : "new"}
          cwd={null}
        />
        <div className="relative flex min-h-0 flex-1 flex-col">
          <WorkbenchRoot />
          {/* AppHeader is an absolute-positioned, transparent overlay
                inside this relative container — see AppHeader for why.
                Mounted after WorkbenchRoot so it stacks on top via DOM order
                even at the same z-index. */}
          <AppHeader />
          {!activePage && chatIsActive && <FloatingChatOverlay />}
        </div>
        {import.meta.env.DEV && isDevInspectorEnabled() && <DevInspector />}
      </div>
    </LayoutMaxProvider>
  );
}

function isDevInspectorEnabled(): boolean {
  if (typeof window === "undefined") return false;
  const params = new URLSearchParams(window.location.search);
  return (
    params.get("inspect") === "1" ||
    window.localStorage.getItem("lens:dev-inspector") === "1"
  );
}
