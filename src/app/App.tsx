import "@/ui/scaffolds";
import "@/ui/workbench/views";
import "@/ui/features/chat/dock/builtins";
import "@/ui/extensions/bundled";
import { WorkbenchShell } from "@/ui/workbench/chrome";
import { NativePaneWindow } from "@/ui/workbench/chrome/NativePaneWindow";
import { TilingSmokeHarness } from "@/ui/workbench/TilingSmokeHarness";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { ControlRequestsHost } from "@/ui/features/chat/ControlRequests";
import { ToastHost } from "@/ui/features/notifications/ToastHost";
import { TooltipProvider } from "@/ui/design/primitives";
import {
  LensRuntimeProvider,
  createTauriPythonRuntime,
  createTestRuntime,
} from "@/runtime";

const lensRuntime = createTauriPythonRuntime();
const testRuntime = createTestRuntime();

export default function App() {
  const search =
    typeof window !== "undefined"
      ? new URLSearchParams(window.location.search)
      : null;
  const nativePaneWindow = search?.get("window") === "pane";

  // Backend-free layout smoke harness (browser smoke matrix).
  if (search?.get("tiling-smoke") === "1") {
    return (
      <LensRuntimeProvider runtime={testRuntime}>
        <TilingSmokeHarness />
      </LensRuntimeProvider>
    );
  }

  return (
    <LensRuntimeProvider runtime={lensRuntime}>
      <WindowStoreProvider>
        <SessionStoreProvider>
          <TooltipProvider>
            {nativePaneWindow ? <NativePaneWindow /> : <WorkbenchShell />}
            <ControlRequestsHost />
            <ToastHost />
          </TooltipProvider>
        </SessionStoreProvider>
      </WindowStoreProvider>
    </LensRuntimeProvider>
  );
}
