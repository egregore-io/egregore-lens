import { useEffect } from "react";
import { AppHeader } from "./AppHeader";
import { LayoutMaxProvider } from "@/stores/workbench/layout";
import { TitleBar } from "./TitleBar";
import { useAppChromePort } from "@/stores/workbench/appChrome";
import { DevInspector } from "@/ui/dev/DevInspector";
import { SettingsProvider } from "@/stores/workbench/appChrome";
import { WorkbenchRoot } from "@/ui/workbench";
import { FloatingChatOverlay } from "@/ui/features/chat/FloatingChatOverlay";
import { useWindowPort } from "@/stores/workbench/windows";
import {
  activePaneContributionIdForState,
  defaultPaneIdForContribution,
  hasWorkbenchPane,
} from "@/ui/workbench/protocol";

const CHAT_PANE_ID = defaultPaneIdForContribution("chat");

export function WorkbenchShell() {
  const { activeProfileName, sessionCycle } = useAppChromePort();

  return (
    <SettingsProvider>
      <WorkbenchShellContent
        activeProfileName={activeProfileName}
        episode={sessionCycle}
      />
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
  const windows = useWindowPort();
  const activePaneContributionId = activePaneContributionIdForState(windows);
  const chatIsActive =
    activePaneContributionId === null || activePaneContributionId === "chat";

  useEffect(() => {
    const activePaneIsMissing =
      windows.activePaneId != null &&
      !hasWorkbenchPane(windows, (pane) => pane.id === windows.activePaneId);
    if (activePaneIsMissing) windows.focusPane(CHAT_PANE_ID);
  }, [windows]);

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
          {chatIsActive && <FloatingChatOverlay />}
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
