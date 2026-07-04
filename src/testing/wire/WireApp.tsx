import { useEffect, useState } from "react";
import { LensRuntimeProvider } from "@/runtime";
import type { LensRuntimeContract } from "@/runtime/LensRuntimeContract";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { TooltipProvider } from "@/ui/design/primitives";
import { ControlRequestsHost } from "@/ui/features/chat/ControlRequests";
import { ToastHost } from "@/ui/features/notifications/ToastHost";
import { WorkbenchShell } from "@/ui/workbench/chrome";
import {
  createWireSnapshotRuntime,
  seedWirePluginIdentity,
} from "./snapshot";
import { validateWireSnapshot } from "./wireSnapshotSchema";

export function WireApp() {
  const [runtime, setRuntime] = useState<LensRuntimeContract | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function boot() {
      try {
        const module = await import("@/testing/fixtures/wire/nexus-snapshot.json");
        const snapshot = validateWireSnapshot(
          module.default,
          "/home/developer/Projects/egregore-lens/src/testing/fixtures/wire/nexus-snapshot.json",
        );
        seedWirePluginIdentity(snapshot);
        const nextRuntime = createWireSnapshotRuntime(snapshot);
        if (!cancelled) setRuntime(nextRuntime);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!cancelled) setError(message);
      }
    }
    void boot();
    return () => {
      cancelled = true;
    };
  }, []);

  if (error) {
    return <pre role="alert">Wire snapshot boot failed: {error}</pre>;
  }
  if (!runtime) return null;

  return (
    <LensRuntimeProvider runtime={runtime}>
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
