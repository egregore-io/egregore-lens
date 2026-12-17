import { useEffect } from "react";
import { UsageMonitorHost } from "@/ports/usage/UsagePort";
import { recordLensPerfMark } from "@/lib/perfMarks";
import "@/ui/scaffolds";
import "@/ui/workbench/views";
import "@/ui/workbench/overlays/register";
import "@/ui/extensions/bundled";
import { WorkbenchShell } from "@/ui/workbench/chrome";
import { TilingSmokeHarness } from "@/ui/workbench/TilingSmokeHarness";
import { ChatSimHarness } from "@/app/ChatSimHarness";
import { WireApp } from "@/testing/wire/WireApp";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { ControlRequestsHost } from "@/ui/features/chat/ControlRequests";
import { PhoneBannerProvider } from "@/ui/features/notifications/PhoneBanner";
import { ToastHost } from "@/ui/features/notifications/ToastHost";
import { useHookRequestPluginActivation } from "@/plugin/registerManifestPlugins";
import { usePresentedWaitingAgentRequests } from "@/ui/extensions/projects-dashboard/projectWaitingRequests";
import { NeedsYouBadge } from "@/ui/extensions/projects-dashboard/NeedsYouBadge";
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
const APP_BOOT_START_MS = typeof performance !== "undefined" ? performance.now() : 0;
let coldOpenMarkRecorded = false;

function ColdOpenPerfMark() {
  useEffect(() => {
    if (coldOpenMarkRecorded) return;
    coldOpenMarkRecorded = true;
    const emit = () => {
      const now = typeof performance !== "undefined" ? performance.now() : 0;
      recordLensPerfMark("cold_open", now, {
        source: "app.mount",
        details: {
          mountDeltaMs: Math.round(Math.max(0, now - APP_BOOT_START_MS) * 100) / 100,
        },
      });
    };
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      const id = window.requestAnimationFrame(emit);
      return () => window.cancelAnimationFrame(id);
    }
    emit();
    return undefined;
  }, []);
  return null;
}

function WorkbenchToasts({ startBackgroundRequests = false }: { startBackgroundRequests?: boolean }) {
  useHookRequestPluginActivation(startBackgroundRequests);
  const requests = usePresentedWaitingAgentRequests();
  // Live agent prompts are Needs you badge items (badge v5); no separate waiting toast.
  return <>
    <ToastHost />
    <NeedsYouBadge requests={requests} />
  </>;
}

export default function App() {
  const search =
    typeof window !== "undefined" && !document.documentElement.dataset.lensMobile
      ? new URLSearchParams(window.location.search)
      : null;

  // Backend-free layout smoke harness (browser smoke matrix).
  if (search?.get("tiling-smoke") === "1") {
    return (
      <LensRuntimeProvider runtime={testRuntime}>
        <TilingSmokeHarness />
      </LensRuntimeProvider>
    );
  }

  // Backend-free chat simulator: replays a PACT fixture into LensChatHistory.
  if (search?.has("chat-sim")) {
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
                <WorkbenchShell toasts={<WorkbenchToasts />} />
                <ControlRequestsHost />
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
              <ColdOpenPerfMark />
              <UsageMonitorHost />
              <PhoneBannerProvider>
                <WorkbenchShell toasts={<WorkbenchToasts startBackgroundRequests />} />
                <ControlRequestsHost />
              </PhoneBannerProvider>
            </TooltipProvider>
          </SessionStoreProvider>
        </WindowStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>
  );
}
