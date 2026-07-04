import "@/ui/scaffolds";
import "@/ui/workbench/views";
import "@/ui/workbench/overlays/register";
import "@/ui/features/chat/dock/builtins";
import "@/ui/extensions/bundled";
import { WorkbenchShell } from "@/ui/workbench/chrome";
import { NativePaneWindow } from "@/ui/workbench/chrome/NativePaneWindow";
import { AuxLaneSmokeHarness } from "@/ui/workbench/AuxLaneSmokeHarness";
import { TilingSmokeHarness } from "@/ui/workbench/TilingSmokeHarness";
import { ChatSimHarness } from "@/app/ChatSimHarness";
import { WireApp } from "@/testing/wire/WireApp";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { ControlRequestsHost } from "@/ui/features/chat/ControlRequests";
import { ToastHost } from "@/ui/features/notifications/ToastHost";
import { TooltipProvider } from "@/ui/design/primitives";
import {
  LensRuntimeProvider,
  createTauriPythonRuntime,
  createTestRuntime,
} from "@/runtime";
import { createAppTestRuntime } from "@/runtime/implementations/appTestRuntime";

const lensRuntime = createTauriPythonRuntime();
const testRuntime = createTestRuntime();
const appTestRuntime = createAppTestRuntime();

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

  if (search?.get("aux-lane-smoke") === "1") {
    return <AuxLaneSmokeHarness />;
  }

  // Backend-free chat simulator: replays a PACT fixture into LensChatHistory.
  if (search?.get("chat-sim") === "1") {
    return <ChatSimHarness />;
  }

  if (import.meta.env.DEV && search?.get("wire") === "1") {
    return <WireApp />;
  }

  if (search?.get("app-test") === "1") {
    return (
      <LensRuntimeProvider runtime={appTestRuntime}>
        <WorkbenchEngineProvider>
          <WindowStoreProvider>
            <SessionStoreProvider>
              <TooltipProvider>
                <WorkbenchShell />
                <ControlRequestsHost />
                <ToastHost />
              </TooltipProvider>
            </SessionStoreProvider>
          </WindowStoreProvider>
        </WorkbenchEngineProvider>
      </LensRuntimeProvider>
    );
  }

  return (
    <LensRuntimeProvider runtime={lensRuntime}>
      <WorkbenchEngineProvider>
        <WindowStoreProvider>
          <SessionStoreProvider>
            <TooltipProvider>
              {nativePaneWindow ? <NativePaneWindow /> : <WorkbenchShell />}
              <ControlRequestsHost />
              <ToastHost />
            </TooltipProvider>
          </SessionStoreProvider>
        </WindowStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>
  );
}
