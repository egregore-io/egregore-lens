import "@/ui/scaffolds";
import "@/ui/workbench/views";
import "@/ui/features/chat/dock/builtins";
import "@/ui/extensions/bundled";
import { WorkbenchShell } from "@/ui/workbench/chrome";
import { NativePaneWindow } from "@/ui/workbench/chrome/NativePaneWindow";
import { TilingSmokeHarness } from "@/ui/workbench/TilingSmokeHarness";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { WindowStoreProvider } from "@/stores/workbench/windows";

export default function App() {
  const search =
    typeof window !== "undefined"
      ? new URLSearchParams(window.location.search)
      : null;
  const nativePaneWindow = search?.get("window") === "pane";

  // Backend-free layout smoke harness (browser smoke matrix).
  if (search?.get("tiling-smoke") === "1") {
    return <TilingSmokeHarness />;
  }

  return (
    <WindowStoreProvider>
      <SessionStoreProvider>
        {nativePaneWindow ? <NativePaneWindow /> : <WorkbenchShell />}
      </SessionStoreProvider>
    </WindowStoreProvider>
  );
}
