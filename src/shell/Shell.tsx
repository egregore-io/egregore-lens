import { useState } from "react";
import { getMode } from "@/lib/modes/registry";
import { AppHeader } from "./AppHeader";
import { HeaderPortalProvider } from "./HeaderPortal";
import { LayoutTree } from "./LayoutTree";
import { LayoutMaxProvider } from "./LayoutMaxContext";
import { FloatingComposer } from "./FloatingComposer";
import { TitleBar } from "./TitleBar";
import { useWorkspace } from "@/workspace/WorkspaceProvider";
import { DevInspector } from "@/dev/DevInspector";
import { SettingsPage } from "./SettingsPage";
import { SettingsProvider, useSettings } from "./SettingsContext";
import { AppPageProvider, useAppPage } from "./AppPageContext";

export function Shell() {
  // Generalist is the only mode wired in Stage 0a. Mode-switch UI lands
  // when Project / Terminal modes ship.
  const [modeId] = useState("generalist");
  const mode = getMode(modeId);
  const { activeProfile, snapshot } = useWorkspace();

  if (!mode) {
    return (
      <div className="flex h-screen w-screen items-center justify-center">
        Mode not registered: {modeId}
      </div>
    );
  }

  return (
    <SettingsProvider>
      <AppPageProvider>
        <ShellContent
          mode={mode}
          activeProfileName={activeProfile?.bundle.name ?? null}
          episode={snapshot?.episode ?? null}
        />
      </AppPageProvider>
    </SettingsProvider>
  );
}

function ShellContent({
  mode,
  activeProfileName,
  episode,
}: {
  mode: NonNullable<ReturnType<typeof getMode>>;
  activeProfileName: string | null;
  episode: number | null;
}) {
  const { settingsOpen } = useSettings();
  const { activePage } = useAppPage();

  return (
    <LayoutMaxProvider>
      <HeaderPortalProvider>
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
              <LayoutTree node={mode.defaultLayout} path={`${mode.id}/root`} />
              {/* AppHeader is an absolute-positioned, transparent overlay
                    inside this relative container — see AppHeader for why.
                    Mounted after LayoutTree so it stacks on top via DOM order
                    even at the same z-index. */}
              {!activePage && <AppHeader />}
              {!activePage && <FloatingComposer />}
            </div>
          )}
          {import.meta.env.DEV && isDevInspectorEnabled() && <DevInspector />}
        </div>
      </HeaderPortalProvider>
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
