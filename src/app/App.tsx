import { Suspense, lazy, useEffect, useState } from "react";
import { UsageMonitorHost } from "@/ports/usage/UsagePort";
import { recordLensPerfMark } from "@/lib/perfMarks";
import "@/ui/scaffolds";
import "@/ui/workbench/views";
import "@/ui/workbench/overlays/register";
import "@/ui/extensions/bundled";
import { WorkbenchShell } from "@/ui/workbench/chrome";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { currentWindowId, isPopoutWindowId } from "@/stores/workbench/windows/osWindows";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { ControlRequestsHost } from "@/ui/features/chat/ControlRequests";
import { PhoneBannerProvider } from "@/ui/features/notifications/PhoneBanner";
import { ToastHost } from "@/ui/features/notifications/ToastHost";
import { useHookRequestPluginActivation } from "@/plugin/registerManifestPlugins";
import { TooltipProvider } from "@/ui/design/primitives";
import {
  LensRuntimeProvider,
  createTauriPythonRuntime,
  type LensRuntimeContract,
} from "@/runtime";

const LazyTilingSmokeHarness = lazy(async () => {
  const [{ TilingSmokeHarness }, { createTestRuntime }] = await Promise.all([
    import("@/ui/workbench/TilingSmokeHarness"),
    import("@/runtime"),
  ]);
  const testRuntime = createTestRuntime();
  return {
    default: function TilingSmokeEntry() {
      return (
        <LensRuntimeProvider runtime={testRuntime}>
          <TilingSmokeHarness />
        </LensRuntimeProvider>
      );
    },
  };
});

const LazyChatSimHarness = lazy(() =>
  import("@/app/ChatSimHarness").then((m) => ({ default: m.ChatSimHarness })),
);

const LazyWireApp = lazy(() =>
  import("@/testing/wire/WireApp").then((m) => ({ default: m.WireApp })),
);

function AppTestEntry() {
  const [runtime, setRuntime] = useState<LensRuntimeContract | null>(null);
  useEffect(() => {
    let active = true;
    void import("@/runtime/implementations/appTestRuntime").then(({ createAppTestRuntime }) => {
      if (active) setRuntime(createAppTestRuntime());
    });
    return () => {
      active = false;
    };
  }, []);
  if (!runtime) return null;
  return (
    <LensRuntimeProvider runtime={runtime}>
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

const lensRuntime = createTauriPythonRuntime();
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

const LazyNeedsYouBadgeHost = lazy(() =>
  Promise.all([
    import("@/ui/extensions/projects-dashboard/projectWaitingRequests"),
    import("@/ui/extensions/projects-dashboard/NeedsYouBadge"),
  ]).then(([{ usePresentedWaitingAgentRequests }, { NeedsYouBadge }]) => ({
    default: function NeedsYouBadgeHost() {
      const requests = usePresentedWaitingAgentRequests();
      return <NeedsYouBadge requests={requests} />;
    },
  })),
);

function WorkbenchToasts({ startBackgroundRequests = false }: { startBackgroundRequests?: boolean }) {
  useHookRequestPluginActivation(startBackgroundRequests);
  // Live agent prompts are Needs you badge items (badge v5); no separate waiting toast.
  return <>
    <ToastHost />
    <Suspense fallback={null}>
      <LazyNeedsYouBadgeHost />
    </Suspense>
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
      <Suspense fallback={null}>
        <LazyTilingSmokeHarness />
      </Suspense>
    );
  }

  // Backend-free chat simulator: replays a PACT fixture into LensChatHistory.
  if (search?.has("chat-sim")) {
    return (
      <Suspense fallback={null}>
        <LazyChatSimHarness />
      </Suspense>
    );
  }

  if (import.meta.env.DEV && search?.get("wire") === "1") {
    return (
      <Suspense fallback={null}>
        <LazyWireApp />
      </Suspense>
    );
  }

  if (search?.get("app-test") === "1") {
    return <AppTestEntry />;
  }

  // T-1806: a pop-out is a real OS window running the same workbench with its own layout.
  // App-wide background work (usage monitor, hook requests) runs once, in the main window,
  // so a pop-out adds no polling of its own.
  const windowId = currentWindowId(typeof window === "undefined" ? "" : window.location.search);
  const popout = isPopoutWindowId(windowId);
  return (
    <LensRuntimeProvider runtime={lensRuntime}>
      <WorkbenchEngineProvider>
        <WindowStoreProvider>
          <SessionStoreProvider>
            <TooltipProvider>
              <ColdOpenPerfMark />
              {popout ? null : <UsageMonitorHost />}
              <PhoneBannerProvider>
                <WorkbenchShell
                  windowId={windowId}
                  toasts={<WorkbenchToasts startBackgroundRequests={!popout} />}
                />
                <ControlRequestsHost />
              </PhoneBannerProvider>
            </TooltipProvider>
          </SessionStoreProvider>
        </WindowStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>
  );
}
