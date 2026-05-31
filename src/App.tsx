import "./scaffolds";
import "./features/chat/dock/builtins";
import "./extensions/bundled";
import { Shell } from "./shell/Shell";
import { SettingsProvider } from "./shell/SettingsContext";
import { ContextExplorerWindow } from "./surfaces/context/ContextExplorerSurface";
import { SessionStoreProvider } from "./stores/sessions";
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
      <SessionStoreProvider>
        <Shell />
      </SessionStoreProvider>
    </WindowStoreProvider>
  );
}

function isContextExplorerWindow(): boolean {
  if (typeof window === "undefined") return false;
  const params = new URLSearchParams(window.location.search);
  return params.get("lensWindow") === "context_explorer";
}
