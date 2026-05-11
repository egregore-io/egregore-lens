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
  const { activeProfile, activeSessionMeta, snapshot } = useWorkspace();
  const cycle = latestNumber(activeSessionMeta?.current_cycle, snapshot?.episode);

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
          episode={cycle}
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
              <AppHeader />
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

function latestNumber(
  a: number | null | undefined,
  b: number | null | undefined,
): number | null {
  const values = [a, b].filter(
    (value): value is number =>
      typeof value === "number" && Number.isFinite(value),
  );
  if (values.length === 0) return null;
  return Math.max(...values);
}
