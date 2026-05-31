import { AppHeader } from "./AppHeader";
import { LayoutMaxProvider } from "./LayoutMaxContext";
import { TitleBar } from "./TitleBar";
import { useAppChromePort } from "@/stores/appChrome";
import { DevInspector } from "@/dev/DevInspector";
import { SettingsPage } from "@/features/app-pages/SettingsPage";
import { SettingsProvider, useSettings } from "./SettingsContext";
import { AppPageProvider, useAppPage } from "./AppPageContext";
import { WorkbenchRoot } from "@/workbench";
import { FloatingChatOverlay } from "@/features/chat/FloatingChatOverlay";

export function Shell() {
  const { activeProfileName, sessionCycle } = useAppChromePort();

  return (
    <SettingsProvider>
      <AppPageProvider>
        <ShellContent
          activeProfileName={activeProfileName}
          episode={sessionCycle}
        />
      </AppPageProvider>
    </SettingsProvider>
  );
}

function ShellContent({
  activeProfileName,
  episode,
}: {
  activeProfileName: string | null;
  episode: number | null;
}) {
  const { settingsOpen } = useSettings();
  const { activePage } = useAppPage();

  return (
    <LayoutMaxProvider>
      <div className="lens-app-shell flex h-screen w-screen flex-col bg-background text-foreground">
        <TitleBar
          profileName={activeProfileName}
          sessionTitle={episode != null ? `cycle ${episode}` : "new"}
          cwd={null}
        />
        {settingsOpen ? (
          <SettingsPage />
        ) : (
          <div className="relative flex min-h-0 flex-1 flex-col">
            <WorkbenchRoot />
            {/* AppHeader is an absolute-positioned, transparent overlay
                  inside this relative container — see AppHeader for why.
                  Mounted after WorkbenchRoot so it stacks on top via DOM order
                  even at the same z-index. */}
            <AppHeader />
            {!activePage && <FloatingChatOverlay />}
          </div>
        )}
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
