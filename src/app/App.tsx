import { Suspense, lazy, useEffect, useState } from "react";
import { UsageMonitorHost } from "@/ports/usage/UsagePort";
import { recordLensPerfMark } from "@/lib/perfMarks";
import "@/ui/scaffolds";
import "@/ui/workbench/views";
import "@/ui/workbench/overlays/register";
import "@/app/bundledExtensions";
import { WorkbenchShell } from "@/ui/workbench/chrome";
import { WholeScreenSlotsProvider } from "@/ui/workbench/wholeScreen";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { currentWindowId, isPopoutWindowId } from "@/stores/workbench/windows/osWindows";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { useControlRequests } from "@/stores/controlRequests/controlRequests";
import { PhoneBannerProvider } from "@/ui/features/notifications/PhoneBanner";
import { ToastHost } from "@/ui/features/notifications/ToastHost";
import { toast } from "@/stores/toasts";
import { useHookRequestPluginActivation } from "@/plugin/registerManifestPlugins";
import { useReportPluginsOff } from "@/plugin/runtime/reportPluginsOff";
import { TooltipProvider } from "@/ui/design/primitives";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import {
  LensRuntimeProvider,
  createTauriPythonRuntime,
  type LensRuntimeContract,
} from "@/runtime";

const LazyControlRequestsHost = lazy(() =>
  import("@/ui/features/chat/ControlRequests").then((m) => ({ default: m.ControlRequestsHost })),
);

function ControlRequestsHost() {
  // Keep chat control-request card UI & CSS out of cold boot unless
  // at least one control request is actually active.
  const requests = useControlRequests();
  if (requests.length === 0) return null;
  return (
    <Suspense fallback={null}>
      <LazyControlRequestsHost />
    </Suspense>
  );
}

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
      const nav =
        typeof performance !== "undefined" && typeof performance.getEntriesByType === "function"
          ? (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)
          : undefined;
      const firstPaint =
        typeof performance !== "undefined" && typeof performance.getEntriesByType === "function"
          ? performance
              .getEntriesByType("paint")
              .find((entry) => entry.name === "first-contentful-paint" || entry.name === "first-paint")
          : undefined;
      const entryStartMs =
        typeof window !== "undefined"
          ? (window as typeof window & { __lensEntryStartMs?: number }).__lensEntryStartMs
          : undefined;
      const roundMilliseconds = (v: number) => Math.round(Math.max(0, v) * 100) / 100;
      recordLensPerfMark("cold_open", now, {
        source: "app.mount",
        details: {
          mountDeltaMs: roundMilliseconds(now - APP_BOOT_START_MS),
          bootStartMs: roundMilliseconds(APP_BOOT_START_MS),
          ...(typeof entryStartMs === "number" ? { entryStartMs: roundMilliseconds(entryStartMs) } : {}),
          ...(nav && Number.isFinite(nav.responseEnd) ? { navResponseEndMs: roundMilliseconds(nav.responseEnd) } : {}),
          ...(nav && Number.isFinite(nav.domInteractive) ? { domInteractiveMs: roundMilliseconds(nav.domInteractive) } : {}),
          ...(firstPaint && Number.isFinite(firstPaint.startTime)
            ? { firstPaintMs: roundMilliseconds(firstPaint.startTime) }
            : {}),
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

const LazyPhoneNeedsYou = lazy(() =>
  Promise.all([
    import("@/ui/extensions/projects-dashboard/projectWaitingRequests"),
    import("@/ui/extensions/projects-dashboard/NeedsYouBadge"),
  ]).then(([{ usePresentedWaitingAgentRequests }, { NeedsYouBadge }]) => ({
    default: function PhoneNeedsYou() {
      return <NeedsYouBadge requests={usePresentedWaitingAgentRequests()} />;
    },
  })),
);

const LazyEaseOfAccess = lazy(() =>
  Promise.all([
    import("@/ui/extensions/projects-dashboard/projectWaitingRequests"),
    import("@/ui/extensions/projects-dashboard/access/EaseOfAccess"),
  ]).then(([{ usePresentedWaitingAgentRequests }, { EaseOfAccess }]) => ({
    default: function EaseOfAccessHost({ popout }: { popout: boolean }) {
      return <EaseOfAccess requests={usePresentedWaitingAgentRequests()} popout={popout} />;
    },
  })),
);

function WorkbenchToasts({ startBackgroundRequests = false }: { startBackgroundRequests?: boolean }) {
  useHookRequestPluginActivation(startBackgroundRequests);
  useReportPluginsOff(startBackgroundRequests);
  const phone = usePhoneLayout();
  useEffect(() => {
    if (!startBackgroundRequests || typeof window === "undefined") return;
    const api = window.lensElectron;
    if (!api?.graphicsGetStatus) return;
    let cancelled = false;
    let rafFirst = 0;
    let rafSecond = 0;
    const maybeNotify = (status: { fallbackNotice?: { message: string; shown: boolean } | null } | null) => {
      if (cancelled || !status?.fallbackNotice || status.fallbackNotice.shown) return;
      toast({ kind: "info", message: status.fallbackNotice.message, durationMs: 7000 });
      void api.graphicsAckFallback?.().catch(() => {});
    };
    void api.graphicsGetStatus().then(maybeNotify).catch(() => {});
    const unsubscribe = api.onGraphicsStatus?.(maybeNotify);
    if (api.graphicsNotifyPainted && typeof window.requestAnimationFrame === "function") {
      rafFirst = window.requestAnimationFrame(() => {
        if (cancelled) return;
        rafSecond = window.requestAnimationFrame(() => {
          if (cancelled) return;
          const renderer = readWebglRendererString();
          void api.graphicsNotifyPainted?.(renderer ? { renderer } : undefined).catch(() => {});
        });
      });
    }
    return () => {
      cancelled = true;
      if (rafFirst) window.cancelAnimationFrame(rafFirst);
      if (rafSecond) window.cancelAnimationFrame(rafSecond);
      unsubscribe?.();
    };
  }, [startBackgroundRequests]);
  // Live agent prompts are entries of Needs you; there is no separate toast for them.
  return <>
    <ToastHost />
    <Suspense fallback={null}>
      {phone ? <LazyPhoneNeedsYou /> : <LazyEaseOfAccess popout={!startBackgroundRequests} />}
    </Suspense>
  </>;
}

function readWebglRendererString(): string | null {
  try {
    const canvas = document.createElement("canvas");
    const gl =
      (canvas.getContext("webgl2") as WebGLRenderingContext | null) ||
      (canvas.getContext("webgl") as WebGLRenderingContext | null);
    if (!gl) return null;
    let renderer: unknown = null;
    const debugExt = gl.getExtension("WEBGL_debug_renderer_info");
    if (debugExt) {
      renderer = gl.getParameter(debugExt.UNMASKED_RENDERER_WEBGL);
    }
    if (typeof renderer !== "string" || !renderer.trim()) {
      renderer = gl.getParameter(gl.RENDERER);
    }
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return typeof renderer === "string" && renderer.trim() ? renderer.trim() : null;
  } catch {
    return null;
  }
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

  // a pop-out is a real OS window running the same workbench with its own layout.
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
                <WholeScreenSlotsProvider>
                  <WorkbenchShell
                    windowId={windowId}
                    toasts={<WorkbenchToasts startBackgroundRequests={!popout} />}
                  />
                  <ControlRequestsHost />
                </WholeScreenSlotsProvider>
              </PhoneBannerProvider>
            </TooltipProvider>
          </SessionStoreProvider>
        </WindowStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>
  );
}
