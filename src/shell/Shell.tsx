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
    <LayoutMaxProvider>
      <HeaderPortalProvider>
        <div className="flex h-screen w-screen flex-col bg-background text-foreground">
          <TitleBar
            profileName={activeProfile?.bundle.name ?? null}
            sessionTitle={
              snapshot && snapshot.episode != null
                ? `cycle ${snapshot.episode}`
                : "new"
            }
            cwd={null}
          />
          <div className="relative flex min-h-0 flex-1 flex-col">
            <LayoutTree node={mode.defaultLayout} path={`${mode.id}/root`} />
            {/* AppHeader is an absolute-positioned, transparent overlay
                inside this relative container — see AppHeader for why.
                Mounted after LayoutTree so it stacks on top via DOM order
                even at the same z-index. */}
            <AppHeader />
            <FloatingComposer />
          </div>
          {import.meta.env.DEV && <DevInspector />}
        </div>
      </HeaderPortalProvider>
    </LayoutMaxProvider>
  );
}
