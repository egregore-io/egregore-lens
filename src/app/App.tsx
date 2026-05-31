import "@/ui/scaffolds";
import "@/ui/features/chat/dock/builtins";
import "@/ui/extensions/bundled";
import { WorkbenchShell } from "@/ui/workbench/chrome";
import { SettingsProvider } from "@/stores/workbench/appChrome";
import { ContextExplorerWindow } from "@/ui/features/context-explorer";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { WindowStoreProvider } from "@/stores/workbench/windows";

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
        <WorkbenchShell />
      </SessionStoreProvider>
    </WindowStoreProvider>
  );
}

function isContextExplorerWindow(): boolean {
  if (typeof window === "undefined") return false;
  const params = new URLSearchParams(window.location.search);
  return params.get("lensWindow") === "context_explorer";
}
