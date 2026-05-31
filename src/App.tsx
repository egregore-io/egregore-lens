import "./scaffolds";
import "./lib/modes/registry";
import "./surfaces/chat/dock/builtins";
import { WorkspaceProvider } from "./workspace/WorkspaceProvider";
import { Shell } from "./shell/Shell";
import { SettingsProvider } from "./shell/SettingsContext";
import { ContextExplorerWindow } from "./surfaces/context/ContextExplorerSurface";
import { WindowStoreProvider } from "./stores/windows";

export default function App() {
  if (isContextExplorerWindow()) {
    return (
      <WindowStoreProvider>
        <SettingsProvider>
          <div className="h-screen w-screen bg-background text-foreground">
            <ContextExplorerWindow />
          </div>
        </SettingsProvider>
      </WindowStoreProvider>
    );
  }

  return (
    <WindowStoreProvider>
      <WorkspaceProvider>
        <Shell />
      </WorkspaceProvider>
    </WindowStoreProvider>
  );
}

function isContextExplorerWindow(): boolean {
  if (typeof window === "undefined") return false;
  const params = new URLSearchParams(window.location.search);
  return params.get("lensWindow") === "context_explorer";
}
